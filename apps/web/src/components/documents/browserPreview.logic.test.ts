import { expect, it } from "vitest";
import { allowLocalPreview } from "./browserPreview.logic";

it("only a host with an offline engine may fall back to a local iframe", () => {
  const reason = "Rust engine offline";
  const local = "http://127.0.0.1:8080/other";
  expect(allowLocalPreview(local, true, reason)).toBe(true);
  expect(
    allowLocalPreview(
      "https://localhost",
      true,
      "Install Chromium/Chrome or set PRISM_ROVER_BROWSER",
    ),
  ).toBe(true);
  expect(allowLocalPreview(local, false, reason)).toBe(false);
  for (const url of [
    "",
    "https://example.org",
    "http://ipc.localhost",
    "http://user@localhost",
    "ftp://localhost",
  ]) {
    expect(allowLocalPreview(url, true, reason)).toBe(false);
  }
  for (const refusal of [
    "",
    "Chromium rejected request",
    "unsafe Chromium endpoint record",
    "engine disconnected",
    "page unavailable",
    "blocked: Rust engine offline",
    "chrome not supported",
  ]) {
    expect(allowLocalPreview(local, true, refusal)).toBe(false);
  }
});
