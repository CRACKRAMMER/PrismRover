import { chmod, copyFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Page } from "@playwright/test";
import { REPO_ROOT } from "./proverd";

export interface WebPreviewHandle {
  readonly url: string;
  close(): Promise<void>;
}

const previewOrigins = new Set<string>();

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
  const origin = new URL(localUrl).origin;
  previewOrigins.add(origin);
  return {
    url: localUrl.replace(/\/$/, ""),
    async close() {
      previewOrigins.delete(origin);
      await server.close();
    },
  };
}

export async function prepareFakeAcpBinary(workDir: string): Promise<string> {
  return prepareFakeBinary(workDir, "fakeAcpAgent.mjs");
}

export async function prepareFakeBinary(workDir: string, file: "fakeAcpAgent.mjs"|"fakeCodexServer.mjs"|"fakePiRpc.mjs"|"fakeClaudeStream.mjs") {
  const scriptPath = resolve(__dirname, file);
  const fixture = join(workDir,file);
  await copyFile(scriptPath,fixture);
  if (process.platform === "win32") {
    const cmdPath = join(workDir, file+".cmd");
    await writeFile(cmdPath, `@echo off\r\n"${process.execPath}" "${fixture}" %*\r\n`, "utf8");
    return cmdPath;
  }
  await chmod(fixture,0o700);
  return fixture;
}

export async function seedLiveConnection(
  page: Page,
  opts: {
    localHttpUrl: string;
    authToken: string;
    viaQuery?: boolean;
    locale?: "en" | "zh";
  },
): Promise<void> {
  await page.addInitScript(
    ({ localHttpUrl, authToken, locale, origins, viaQuery }) => {
      if (window.top !== window || !origins.includes(location.origin)) return;
      localStorage.setItem("prismrover.locale", locale);
      localStorage.setItem("prismrover.secure.live_primary_url", localHttpUrl);
      if (viaQuery) {
        // Exercise URL capture without sending credentials in a navigation.
        const url = new URL(location.href);
        url.searchParams.set("token", authToken);
        history.replaceState(null, "", url);
      } else {
        localStorage.setItem("prismrover.secure.token.primary", JSON.stringify({ url: localHttpUrl, token: authToken }));
      }
    },
    {
      localHttpUrl: opts.localHttpUrl,
      origins: [...previewOrigins],
      viaQuery: opts.viaQuery ?? false,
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

// Chromium includes the entire WebSocket URL in a failed connection
// diagnostic. Scrub it before buffering, not just when printing an assertion.
export function privateDiagnostic(message: string) {
  return message
    .replace(/rover-auth\.[\w-]+/gi, "[redacted]")
    .replace(/([?&](?:auth[_-]?token|access[_-]?token|token|api[_-]?key|code)=)[^\s&'"#]*/gi, "$1[redacted]")
    .replace(/(authorization\s*:\s*(?:bearer|basic)\s+)[^\s'"]+/gi, "$1[redacted]")
    .replace(/("(?:authToken|access_token|apiKey|token)"\s*:\s*")[^"]*/gi, "$1[redacted]");
}

export function attachBrowserErrorCollector(page: Page): BrowserErrorCollector {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];

  page.on("pageerror", (err) => {
    pageErrors.push(privateDiagnostic(err.message || String(err)));
  });
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      consoleErrors.push(privateDiagnostic(msg.text()));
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
