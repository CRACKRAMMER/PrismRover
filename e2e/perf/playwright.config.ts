import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: ".",
  workers: 1,
  retries: 0,
  timeout: 180_000,
  expect: { timeout: 8000 },
  outputDir: "../test-results/perf",
  reporter: "list",
  use: {
    trace: "off",
    screenshot: "off",
    headless: true,
    viewport: { width: 1366, height: 860 },
  },
});
