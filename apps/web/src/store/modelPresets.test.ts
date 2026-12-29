import { describe, expect, it } from "vitest";
import {
  addCustomPreset,
  BUILTIN_MODEL_PRESETS,
  loadCustomPresets,
  removeCustomPreset,
} from "./modelPresets";

describe("modelPresets", () => {
  it("provides three built-in presets without hardcoded vendor models", () => {
    expect(BUILTIN_MODEL_PRESETS).toHaveLength(3);
    for (const p of BUILTIN_MODEL_PRESETS) {
      expect(p.builtin).toBe(true);
      expect(p.model).toBeUndefined();
    }
  });

  it("saves, deduplicates by name, reloads, and deletes custom presets safely", () => {
    const first = addCustomPreset([], {
      name: "  My Fast Profile  ",
      provider: "api",
      model: "gpt-4.1-mini",
      reasoningEffort: "low",
    });
    expect(first).toHaveLength(1);
    expect(first[0].name).toBe("My Fast Profile");

    const updated = addCustomPreset(first, {
      name: "My Fast Profile",
      provider: "codex",
      model: "gpt-5.2-codex",
      reasoningEffort: "high",
    });
    expect(updated).toHaveLength(1);
    expect(updated[0].provider).toBe("codex");

    const reloaded = loadCustomPresets(JSON.stringify([...BUILTIN_MODEL_PRESETS, ...updated]));
    expect(reloaded).toHaveLength(1);
    expect(reloaded[0].name).toBe("My Fast Profile");
    expect(loadCustomPresets("{broken json")).toEqual([]);

    const afterDelete = removeCustomPreset(reloaded, reloaded[0].id);
    expect(afterDelete).toHaveLength(0);
    expect(removeCustomPreset(BUILTIN_MODEL_PRESETS, BUILTIN_MODEL_PRESETS[0].id)).toHaveLength(3);
  });
});

it("discards injected authorization and retains separate local presets per host", () => {
  const saved=loadCustomPresets(JSON.stringify([
    {id:"test",name:"Fast",policy:"turbo",mode:"execute",provider:"api",host:"a"},
    {id:"builtin:fast_fix",name:"Fast"},
    {id:"invalid",name:"Wrong",model:[]},
    {id:"test",name:"Duplicate"}
  ]));
  expect(saved).toEqual([{id:"test",name:"Fast",provider:"api",host:"a"}]);
  expect(addCustomPreset(saved,{name:"Fast",host:"b",provider:"codex"})).toHaveLength(2);
  expect(BUILTIN_MODEL_PRESETS.some(p => "policy" in p || ("mode" in p && p.mode!=="plan"))).toBe(false);
});
