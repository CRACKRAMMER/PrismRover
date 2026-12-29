import { describe, expect, it } from "vitest";
import { searchSettings } from "./settingsDirectory.logic";

const owner = { owner: true, desktop: true, hostPower: true };
describe("Settings search", () => {
  it("opens consumption first for token, but preserves the API token shortcut", () => {
    expect(searchSettings("Token", owner)[0]?.row).toBe("usage");
    expect(searchSettings("API token", owner)[0]?.row).toBe("api-profiles");
  });
  it("hides unsupported and host-specific fields from companions", () => {
    for (const q of ["API token", "speech", "tray", "power", "pairing", "SSH"]) {
      expect(searchSettings(q, { owner: false, desktop: false, hostPower: false })).toEqual([]);
    }
  });
});
