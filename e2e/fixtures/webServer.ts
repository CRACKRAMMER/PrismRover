import { chmod, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Page } from "@playwright/test";
import { REPO_ROOT } from "./proverd";

export interface WebPreviewHandle {
  readonly url: string;
  close(): Promise<void>;
}

export async function startWebPreview(): Promise<WebPreviewHandle> {
  const { preview } = await import("vite");
  const server = await preview({
    root: resolve(REPO_ROOT, "apps/web"),
    preview: {
      host: "127.0.0.1",
      port: 0,
      strictPort: false,
    },
    logLevel: "error",
  });
  const localUrl = server.resolvedUrls?.local?.[0];
  if (!localUrl) {
    await server.close();
    throw new Error("Vite preview server failed to resolve local URL. Did you run apps/web build?");
  }
  return {
    url: localUrl.replace(/\/$/, ""),
    async close() {
      await server.close();
    },
  };
}

export async function prepareFakeAcpBinary(workDir: string): Promise<string> {
  const scriptPath = resolve(__dirname, "fakeAcpAgent.mjs");
  if (process.platform === "win32") {
    const cmdPath = join(workDir, "fake-acp-agent.cmd");
    await writeFile(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, "utf8");
    return cmdPath;
  }
  await chmod(scriptPath, 0o755);
  return scriptPath;
}

export async function seedLiveConnection(
  page: Page,
  opts: {
    localHttpUrl: string;
    authToken: string;
    locale?: "en" | "zh";
  },
): Promise<void> {
  await page.addInitScript(
    ({ localHttpUrl, authToken, locale }) => {
      if (window.top !== window) return;
      localStorage.setItem("prismrover.locale", locale);
      localStorage.setItem("prismrover.secure.live_primary_url", localHttpUrl);
      localStorage.setItem("prismrover.secure.token.primary", authToken);
    },
    {
      localHttpUrl: opts.localHttpUrl,
      authToken: opts.authToken,
      locale: opts.locale ?? "en",
    },
  );
}

export interface BrowserErrorCollector {
  readonly pageErrors: string[];
  readonly consoleErrors: string[];
  assertClean(allowConsolePatterns?: RegExp[]): void;
}

export function attachBrowserErrorCollector(page: Page): BrowserErrorCollector {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];

  page.on("pageerror", (err) => {
    pageErrors.push(err.message || String(err));
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      consoleErrors.push(msg.text());
    }
  });

  return {
    pageErrors,
    consoleErrors,
    assertClean(allowConsolePatterns: RegExp[] = []) {
      if (pageErrors.length > 0) {
        throw new Error(`Unexpected pageerror(s):\n${pageErrors.join("\n")}`);
      }
      const unexpectedConsole = consoleErrors.filter(
        (line) => !allowConsolePatterns.some((re) => re.test(line)),
      );
      if (unexpectedConsole.length > 0) {
        throw new Error(`Unexpected console.error(s):\n${unexpectedConsole.join("\n")}`);
      }
    },
  };
}
