import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { expect, test, type TestInfo } from "@playwright/test";
import { REPO_ROOT } from "../fixtures/proverd";

/**
 * Thin Playwright wrapper for active standalone UI browser checks in `scripts/*-browser.mjs`.
 *
 * The 5 pre-Rust-v2 scripts (`workbench`, `agents`, `documents`, `extensions`, `codex-chat`)
 * remain untouched in `scripts/` for manual compatibility, while their live CI coverage has
 * graduated into deterministic full-stack journeys:
 *   - `e2e/fullstack/05-documents-revision-and-browser.spec.ts` (documents + extensions)
 *   - `e2e/fullstack/06-workbench-composer-and-browser-use.spec.ts` (workbench + Browser/Computer Use v2)
 *   - `e2e/fullstack/07-agents-catalog-and-grill-me.spec.ts` (agents + codex-chat grill-me)
 */
const ACTIVE_LEGACY_SCRIPTS: Array<{ id: string; file: string }> = [
  { id: "startup", file: "scripts/startup-browser.mjs" },
  { id: "timeline", file: "scripts/timeline-browser.mjs" },
  { id: "editor-host", file: "scripts/editor-host-browser.mjs" },
];

async function runLegacyScript(
  scriptRelPath: string,
  testInfo: TestInfo,
): Promise<{ code: number | null; signal: NodeJS.Signals | null; output: string }> {
  const scriptAbs = resolve(REPO_ROOT, scriptRelPath);
  const chunks: string[] = [];

  const result = await new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
  }>((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [scriptAbs], {
      cwd: REPO_ROOT,
      detached: process.platform !== "win32",
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.on("data", (buf: Buffer) => chunks.push(buf.toString("utf8")));
    child.stderr?.on("data", (buf: Buffer) => chunks.push(buf.toString("utf8")));
    const deadline = setTimeout(() => {
      if (!child.pid) return;
      if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"]);
      else try { process.kill(-child.pid, "SIGKILL"); } catch { /* already exited */ }
      rejectRun(new Error("Browser script timed out"));
    }, 150_000);
    child.once("close", () => clearTimeout(deadline));
    child.on("error", rejectRun);
    child.on("close", (code, signal) => resolveRun({ code, signal }));
  });

  const output = chunks.join("");
  if (result.code !== 0) {
    const logPath = testInfo.outputPath(`${scriptRelPath.replace(/[^\w.-]+/g, "_")}.log`);
    await writeFile(logPath, output, "utf8").catch(() => {});
    await testInfo
      .attach("legacy-script.log", {
        path: logPath,
        contentType: "text/plain",
      })
      .catch(() => {});
  }
  return { ...result, output };
}

test.describe("Legacy UI browser suites (scripts/*-browser.mjs)", () => {
  for (const spec of ACTIVE_LEGACY_SCRIPTS) {
    test(`legacy:${spec.id} (${spec.file})`, async ({}, testInfo) => {
      const res = await runLegacyScript(spec.file, testInfo);
      expect(
        res.code,
        `${spec.file} exited with code=${res.code} signal=${res.signal}\n--- output ---\n${res.output.slice(-4000)}`,
      ).toBe(0);
    });
  }
});
