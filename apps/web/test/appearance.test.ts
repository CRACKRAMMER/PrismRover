import { describe, expect, it, vi } from "vitest";
import {
  configFor,
  defaults,
  exportBackup,
  importFile,
  maxBytes,
  parseAppearance,
  useAppearance,
  validatedShared,
  type Appearance,
} from "../src/theme/appearance";
import { presets, styles } from "@crackrammer/prism-design-react/presets";
import { reconcile, syncNow, useSync } from "../src/theme/sync";

const call = vi.hoisted(() => vi.fn());
vi.mock("@/store/useWorkbenchStore", () => ({ initialTransport: { canSync: () => true, call } }));
describe("Rover / PrismDesign", () => {
  it.each(styles)("round-trips Workshop %s without local device settings", (style) => {
    const local = { editor: "amber" as const, density: "compact" as const };
    const value = importFile(JSON.stringify(presets[style]), { ...defaults, local });
    expect(configFor(value)).toEqual(presets[style]);
    expect(value.local).toEqual(local);
    expect(value.shared).not.toHaveProperty("local");
  });
  it("restores a full backup and preserves overrides when changing designs", () => {
    const saved: Appearance = {
      shared: { style: "glass", accent: "#ac1098" },
      local: { terminal: "ocean", editor: "dark", fontSize: 17, blur: 12, opacity: 89 },
    };
    const withDevice = { ...saved, token: "private", devices: ["host"], link: { host: "host" } };
    const backup = exportBackup(withDevice);
    expect(JSON.parse(backup)).toEqual({ roverAppearance: 1, ...saved });
    const restored = importFile(backup, defaults);
    expect(restored).toEqual(saved);
    const config = configFor(restored);
    expect(config.variables?.fontSize).toBe(17);
    expect(config.variables?.light?.accent).toBe("#ac1098");
    expect(config.variables?.dark?.accent).toBe("#ac1098");
    expect(config.variables).not.toHaveProperty("blur");
    expect(config.variables).not.toHaveProperty("terminal");
  });
  it("accepts 192 KiB imports exactly and reports the offending v1 field", () => {
    const input = '{"version":1}'.padEnd(192 * 1024);
    expect(importFile(input, defaults).shared.config).toEqual({ version: 1 });
    expect(() => importFile(input + " ", defaults)).toThrow("192 KiB");
    const invalid = { version: 1, components: { Button: { defaults: { color: "missing" } } } };
    expect(() => importFile(JSON.stringify(invalid), defaults)).toThrow("components.Button.defaults.color");
  });
  it("counts the entire shared envelope at the 64 KiB boundary", () => {
    // Use valid palette entries. JSON whitespace would be stripped during validation.
    const colors: Record<string, { light: string; dark: string }> = {};
    const entry = { light: "#123456", dark: "#abcdef" };
    const shared = { style: "custom", config: { version: 1, colors } };
    const bytes = () => new TextEncoder().encode(JSON.stringify(shared)).length;
    // c1000..c2453 have equal-length names. Pad the final color to the exact limit.
    for (let i = 1000; i < 2454; i++) colors["c" + i] = entry;
    colors.x = entry;
    const key = "x".repeat(maxBytes - bytes() + 1);
    delete colors.x;
    colors[key] = entry;
    expect(bytes()).toBe(64 * 1024);
    expect(validatedShared(shared)).toEqual(shared);
    delete colors[key];
    colors[key + "x"] = entry;
    expect(bytes()).toBe(64 * 1024 + 1);
    expect(() => validatedShared(shared)).toThrow("64 KiB");
  });
  it("pauses during preview and only sends the portable fields after applying", async () => {
    vi.stubGlobal("localStorage", { setItem: vi.fn(), removeItem: vi.fn() });
    const saved = { shared: { style: "mono" }, local: { fontSize: 17, terminal: "amber" } } as const;
    const original = useAppearance.getState();
    const sync = useSync.getState();
    try {
      useSync.getState().choose("test-host");
      original.preview(saved);
      await syncNow();
      expect(call).not.toHaveBeenCalled();
      call
        .mockResolvedValueOnce({ revision: "1", writable: true, value: null })
        .mockResolvedValueOnce({ revision: "2", writable: true, value: saved.shared });
      original.commit(saved);
      await syncNow();
      expect(call).toHaveBeenCalledTimes(2);
      expect(call).toHaveBeenLastCalledWith(
        "appearance.save",
        { revision: "1", value: saved.shared },
        expect.objectContaining({ nodeId: "test-host" }),
      );
      expect(useSync.getState().status).toBe("ready");
    } finally {
      useAppearance.setState(original, true);
      useSync.setState(sync, true);
      vi.unstubAllGlobals();
    }
  });
  it("rejects bad schema, invalid controls and nonportable payloads", () => {
    for (const v of [
      { version: 2 },
      { version: 1, variables: { radius: -1 } },
      { version: 1, components: { Button: { defaults: { color: "javascript:1" } } } },
    ])
      expect(() => importFile(JSON.stringify(v), defaults)).toThrow();
    expect(() => parseAppearance({ ...defaults, local: { opacity: 2 } })).toThrow();
    expect(() => validatedShared({ style: "glass", terminal: "amber" })).toThrow();
    expect(() => validatedShared({ style: "custom", config: { version: 1, variables: { height: 900 } } })).toThrow();
    expect(() => importFile(" ".repeat(200000), defaults)).toThrow();
  });
  it("requires an explicit decision on first use and concurrent edits", () => {
    const local = { style: "paper" } as const;
    const peer = { value: { style: "core" }, revision: "2", writable: true };
    const link = { host: "A", base: JSON.stringify(defaults.shared), revision: "1" };
    expect(reconcile({ host: "A" }, local, peer)).toBe("conflict");
    expect(reconcile(link, local, peer)).toBe("conflict");
    expect(reconcile(link, defaults.shared, peer)).toBe("receive");
    expect(reconcile(link, local, { ...peer, revision: "1" })).toBe("send");
    expect(reconcile(link, local, { ...peer, revision: "1", writable: false })).toBe("conflict");
    expect(reconcile(link, local, { ...peer, value: null, writable: false })).toBe("wait");
    expect(reconcile(link, local, { ...peer, value: local })).toBe("same");
  });
});
