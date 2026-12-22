import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  timeout: 120_000,
  expect: {
    timeout: 15_000,
  },
  outputDir: "./test-results",
  reporter: [
    ["list"],
    ["html", { outputFolder: "./playwright-report", open: "never" }],
  ],
  use: {
    headless: true,
    viewport: { width: 1366, height: 860 },
    locale: "en-US",
    actionTimeout: 15_000,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "ui",
      testDir: "./ui",
      timeout: 180_000,
      use: {
        // Legacy scripts launch their own isolated Playwright browser instances.
        trace: "off",
        screenshot: "off",
      },
    },
    {
      name: "fullstack",
      testDir: "./fullstack",
      timeout: 120_000,
      use: {
        browserName: "chromium",
        trace: "retain-on-failure",
        screenshot: "only-on-failure",
      },
    },
  ],
});
