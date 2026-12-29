import { createServer } from "node:http";
import { once } from "node:events";
import { readFile, writeFile, unlink, symlink } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { createTempGitRepo } from "../fixtures/gitRepo";
import { startIsolatedProverd } from "../fixtures/proverd";
import {
  attachBrowserErrorCollector,
  seedLiveConnection,
  startWebPreview,
  type WebPreviewHandle,
} from "../fixtures/webServer";

test.describe("05 · Documents, Revision Conflict, Save Copy, Browser Preview & Project Archive", () => {
  let web: WebPreviewHandle;

  test.beforeAll(async () => {
    web = await startWebPreview();
  });

  test.afterAll(async () => {
    await web.close();
  });

  test("edits UTF-8 CSV/code/markdown with revision conflict & save-copy guards, previews local HTTP page safely, and archives/restores projects", async ({
    page,
  }, testInfo) => {
    const daemon = await startIsolatedProverd();
    const errors = attachBrowserErrorCollector(page);

    const localPageServer = createServer((req, res) => {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      if (req.url === "/other") {
        res.end("<h1>Second Preview Route</h1>");
      } else {
        res.end("<h1>Local Preview Target</h1>");
      }
    });
    localPageServer.listen(0, "127.0.0.1");
    await once(localPageServer, "listening");
    const previewPort = (localPageServer.address() as { port: number }).port;

    try {
      const repo = await createTempGitRepo(daemon.home, "docs-journey-repo", {
        "README.md": "# Initial Doc\n",
        "example.ts": "export const value = 1;\n",
        "rows.csv": "\uFEFFid,name\r\n001,小张\r\n",
      });

      await daemon.rpcCall("repo.add", { path: repo.path });

      const {worktrees:[{id:worktreeId}]} = await daemon.rpcCall<{worktrees:{id:string}[]}>("worktree.list");
      if (process.platform !== "win32") {
        const alias = join(repo.path, "git-link");
        await symlink(".git", alias);
        try {
          await expect(daemon.rpcCall("fs.readFile", {worktreeId,path:"git-link/HEAD"})).rejects.toThrow();
          await expect(daemon.rpcCall("fs.createFile", {worktreeId,path:"git-link/probe",content:"blocked"})).rejects.toThrow();
          await expect(readFile(join(repo.path, ".git", "probe"))).rejects.toMatchObject({code:"ENOENT"});
        } finally { await unlink(alias); }
      }
      const report = {worktreeId, path:"报告 草案.md"};
      await daemon.rpcCall("fs.createFile", {...report, content:"版本一"});
      const found = await daemon.rpcCall<{files:{path:string}[]}>("fs.searchFiles",{worktreeId,query:"报告"});
      expect(found.files.map(f=>f.path)).toContain(report.path);
      const original = await daemon.rpcCall<{revision:string;content:string}>("fs.readFile",report);
      expect(original.content).toBe("版本一");
      for(const invalid of [{content:"no base"},{expectedRevision:original.revision},{content:"invalid",expectedRevision:original.revision,encoding:"invalid"}]){
        await expect(daemon.rpcCall("fs.writeFile",{...report,...invalid})).rejects.toThrow();
      }
      await daemon.rpcCall("fs.writeFile",{...report,expectedRevision:original.revision,content:"版本二"});
      expect(await readFile(join(repo.path,report.path),"utf8")).toBe("版本二");
      const file = {worktreeId, path:"race.txt"};
      const race = async (method:string, fields = {}) => {
        const attempts = await Promise.allSettled(["one", "two"].map(content =>
          daemon.rpcCall(method, {...file, ...fields, content})));
        expect(attempts.filter(r => r.status === "fulfilled")).toHaveLength(1);
      };
      await race("fs.createFile");
      const {revision} = await daemon.rpcCall<{revision:string}>("fs.readFile", file);
      const updates = await Promise.allSettled(["three","four"].map(content =>
        daemon.rpcCall("fs.writeFile", {...file,content,expectedRevision:revision})));
      expect(updates.filter(r => r.status === "fulfilled")).toHaveLength(1);
      await unlink(join(repo.path, file.path));
      await expect(daemon.rpcCall("fs.writeFile", {...file, content:"lost", expectedRevision:revision})).rejects.toThrow();
      await expect(readFile(join(repo.path,file.path))).rejects.toMatchObject({code:"ENOENT"});

      // A persisted project with no CLI or profile is a usable workstation.
      // Rehydrate from the host without seeding any session or client selection.
      expect(await daemon.rpcCall("thread.list")).toMatchObject({ threads: [] });
      await daemon.restart();
      await seedLiveConnection(page, {
        localHttpUrl: daemon.runtime.localHttpUrl,
        authToken: daemon.token,
        locale: "en",
      });
      await page.goto(web.url);

      const btn = (name: string) => page.getByRole("button", { name, exact: true });

      const openFile = async (fileName: string) => {
        if (!(await page.locator(".file-list").isVisible())) {
          const filesBtn = page
            .locator(".document-rail button[title='Files'], .tool-links button")
            .filter({ hasText: /^Files$/ })
            .first();
          if (await filesBtn.isVisible().catch(() => false)) {
            await filesBtn.click();
          } else {
            await page.locator('.document-rail button[title="Files"]').first().click();
          }
        }
        await page.locator(".file-list").getByText(fileName, { exact: true }).click();
      };

      // 1. Project archive -> restore -> remove-from-device -> restore-in-settings
      await expect(page.getByText("docs-journey-repo").first()).toBeVisible();
      await expect(page.getByRole("heading", { name: "Project workspace" })).toBeVisible();
      await expect(page.locator(".workspace-start .prompt-box")).toHaveCount(0);
      const moreBtn = page.locator(".side-tree .side-more").first();
      await moreBtn.click();
      await btn("Archive project").click();
      await expect(page.locator(".project-archive")).toBeVisible();
      await page.locator(".project-archive button").first().click();
      await page.getByTitle("Restore to projects").click();
      await expect(moreBtn).toBeVisible();

      await moreBtn.click();
      await page.getByText("Remove from this device…").click();
      await btn("Remove from list").click();
      await expect(moreBtn).toBeHidden();
      await page.keyboard.press("Control+,");
      await btn("Restore project").click();
      await expect(btn("Restore project")).toBeHidden();
      await page.keyboard.press("Escape");
      await expect(page.locator("dialog[open]")).toBeHidden();

      // 2. UTF-8 BOM + CJK CSV round-trip edit in Spreadsheet grid + Source/Table toggle
      await openFile("rows.csv");
      const cellAddr = page.getByLabel("单元格地址");
      await expect(cellAddr).toBeVisible();
      await cellAddr.fill("B2");
      await cellAddr.press("Enter");
      await page.keyboard.press("Enter");
      const cellEditor = page.getByLabel("编辑 B2", { exact: true });
      await expect(cellEditor).toBeVisible();
      await cellEditor.fill("小李");
      await cellEditor.press("Enter");
      await btn("Save").click();
      await expect(page.getByText("Saved rows.csv", { exact: true })).toBeVisible();
      expect(await readFile(join(repo.path, "rows.csv"), "utf8")).toBe(
        "\uFEFFid,name\r\n001,小李\r\n",
      );
      await btn("Source").click();
      await expect(page.locator(".cm-content").getByText("001,小李")).toBeVisible();
      await btn("Table").click();
      await expect(cellAddr).toBeVisible();

      // 3. Code file edit + Ctrl+S save
      await openFile("example.ts");
      await btn("Edit").click();
      const code = page.locator(".cm-content").first();
      await expect(code).toBeVisible();
      await code.click();
      await page.keyboard.press("Control+End");
      await page.keyboard.insertText("// e2e-saved\n");
      await code.press("Control+s");
      await expect(page.getByText("Saved example.ts", { exact: true })).toBeVisible();
      expect(await readFile(join(repo.path, "example.ts"), "utf8")).toContain("// e2e-saved");

      // 4. Markdown draft persistence across tab close + external revision conflict protection + Save copy collision
      await openFile("README.md");
      const mdArea = page.getByLabel("Markdown 源码");
      await expect(mdArea).toBeVisible();
      await mdArea.fill("# Draft from UI\n");
      await btn("Close README.md").click();
      await btn("Keep draft").click();

      await openFile("README.md");
      await expect(mdArea).toHaveValue("# Draft from UI\n");

      // Externally modify README.md on disk -> Save must reject stale revision and never overwrite disk
      await writeFile(join(repo.path, "README.md"), "# External Disk Edit\n", "utf8");
      await btn("Save").click();
      await expect(btn("Compare")).toBeVisible();
      expect(await readFile(join(repo.path, "README.md"), "utf8")).toBe("# External Disk Edit\n");

      // Save copy collision protection: pre-create suggested filename -> must warn & offer alternate name
      await btn("Save copy").click();
      const copyDialog = page.locator("dialog[open]");
      const fileNameInput = copyDialog.getByLabel("File name");
      const firstSuggested = await fileNameInput.inputValue();
      await writeFile(join(repo.path, firstSuggested), "pre-existing-other-device", "utf8");
      await copyDialog.getByRole("button", { name: "Create copy", exact: true }).click();
      await expect(copyDialog.getByText(/Target exists/i)).toBeVisible();
      expect(await readFile(join(repo.path, firstSuggested), "utf8")).toBe(
        "pre-existing-other-device",
      );

      const secondSuggested = await fileNameInput.inputValue();
      expect(secondSuggested).not.toBe(firstSuggested);
      await copyDialog.getByRole("button", { name: "Create copy", exact: true }).click();
      await expect(copyDialog).toBeHidden();
      expect(await readFile(join(repo.path, secondSuggested), "utf8")).toBe("# Draft from UI\n");

      // 5. Built-in Browser preview tab: local HTTP navigation, back/forward history & javascript: URL block
      await page.getByRole("button", { name: "Browser", exact: true }).first().click();
      const addressBar = page.getByLabel("Browser address");
      await expect(addressBar).toBeVisible();
      // A previous preview's fallback must never create an extra iframe
      // before the host has answered the next navigation.
      await page.locator(".web-page").evaluate(root => {
        const frames: string[] = [];
        new MutationObserver(records => {
          for (const record of records) {
            for (const node of record.addedNodes) {
              if (node instanceof HTMLIFrameElement) frames.push(new URL(node.src).pathname);
            }
          }
          root.setAttribute("data-test-navigations", frames.join(" "));
        }).observe(root, {subtree:true, childList:true});
      });
      await addressBar.fill(`http://127.0.0.1:${previewPort}`);
      await addressBar.press("Enter");
      await expect(
        page.frameLocator(".web-page iframe").getByText("Local Preview Target"),
      ).toBeVisible();

      await addressBar.fill(`http://127.0.0.1:${previewPort}/other`);
      await addressBar.press("Enter");
      await expect(
        page.frameLocator(".web-page iframe").getByText("Second Preview Route"),
      ).toBeVisible();

      await page.getByTitle("Previous address").click();
      await expect(addressBar).not.toHaveValue(/\/other$/);
      await page.getByTitle("Next address").click();
      await expect(page.locator('.web-page iframe[src$="/other"]')).toBeVisible();

      await expect(page.frameLocator(".web-page iframe").getByText("Second Preview Route")).toBeVisible();
      await expect(page.locator(".web-page")).toHaveAttribute("data-test-navigations", "/ /other / /other", {timeout:1500});
      await addressBar.fill("javascript:alert(1)");
      await addressBar.press("Enter");
      await expect(page.getByRole("alert").filter({hasText:/Enter an HTTPS/i})).toBeVisible();
      await expect(page.locator(".web-page")).toHaveAttribute("data-test-navigations", "/ /other / /other");

      expect(await daemon.rpcCall("thread.list")).toMatchObject({ threads: [] });
      errors.assertClean();
    } finally {
      await new Promise<void>((r) => localPageServer.close(() => r()));
      await daemon.cleanup(testInfo);
    }
  });
});
