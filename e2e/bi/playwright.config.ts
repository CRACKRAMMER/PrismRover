import { defineConfig } from "@playwright/test";
import config from "../playwright.config";

export default defineConfig({
  ...config,
  testDir: ".",
  projects: [
    { name: "bi-contract", testDir: ".", use: { browserName: "chromium" } },
  ],
  reporter: [["list"]],
  outputDir: "../test-results/bi",
});
