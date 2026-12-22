import { describe, expect, it } from "vitest";
import {
  formatApiModelLabel,
  formatModelPickerChip,
  matchesModelSearch,
  resolveRetainedModelState,
} from "./modelPickerFormat";

describe("formatModelPickerChip", () => {
  it("renders api/<name>/<model> when API profile name is present", () => {
    const out = formatModelPickerChip({
      isApi: true,
      providerLabel: "API Profile",
      profileName: "DeepSeek",
      model: "deepseek-reasoner",
      supportsModel: true,
      effort: "高",
      fallbackModelLabel: "默认模型",
    });
    expect(out.prefix).toBe("api/DeepSeek");
    expect(out.modelSegment).toBe("deepseek-reasoner");
    expect(out.fullLabel).toBe("api/DeepSeek/deepseek-reasoner");
    expect(out.summary).toBe("api/DeepSeek/deepseek-reasoner 高");
    expect(out.unavailable).toBe(false);
  });

  it("falls back to api/<model> without double slashes when profile name is empty or whitespace", () => {
    for (const emptyName of [undefined, "", "   "]) {
      const out = formatModelPickerChip({
        isApi: true,
        providerLabel: "API Profile",
        profileName: emptyName,
        model: "gpt-4o",
        supportsModel: true,
        fallbackModelLabel: "默认模型",
      });
      expect(out.fullLabel).toBe("api/gpt-4o");
      expect(out.fullLabel).not.toContain("//");
    }
  });

  it("uses fallbackModelLabel when API model is empty", () => {
    const out = formatModelPickerChip({
      isApi: true,
      providerLabel: "API Profile",
      profileName: "MyGateway",
      model: "",
      supportsModel: true,
      fallbackModelLabel: "默认模型",
    });
    expect(out.fullLabel).toBe("api/MyGateway/默认模型");
  });

  it("preserves providerLabel/model formatting for single default CLI providers", () => {
    const out = formatModelPickerChip({
      isApi: false,
      driver: "codex",
      providerLabel: "OpenAI Codex",
      model: "gpt-5.3-codex",
      supportsModel: true,
      effort: "Medium",
      fallbackModelLabel: "Default model",
    });
    expect(out.fullLabel).toBe("OpenAI Codex/gpt-5.3-codex");
    expect(out.summary).toBe("OpenAI Codex/gpt-5.3-codex Medium");
  });

  it("formats named multi-instance CLI as <driver>/<name>/<model>", () => {
    const out = formatModelPickerChip({
      isApi: false,
      driver: "codex",
      providerLabel: "OpenAI Codex",
      instanceName: "公司",
      useNamedInstanceFormat: true,
      model: "gpt-5.3-codex",
      supportsModel: true,
      fallbackModelLabel: "默认模型",
    });
    expect(out.prefix).toBe("codex/公司");
    expect(out.fullLabel).toBe("codex/公司/gpt-5.3-codex");
  });
});

describe("resolveRetainedModelState", () => {
  it("retains selected model and marks unavailable when provider or instance is temporarily offline", () => {
    const locked = resolveRetainedModelState({
      provider: "codex",
      selectedModel: "gpt-5.3-codex",
      selectedInstanceId: "inst_codex_work",
      providerAvailable: false,
      instanceExists: true,
      fallbackModelLabel: "默认模型",
    });
    expect(locked.model).toBe("gpt-5.3-codex");
    expect(locked.unavailable).toBe(true);

    const missingInst = resolveRetainedModelState({
      provider: "codex",
      selectedModel: "gpt-5.3-codex",
      selectedInstanceId: "inst_deleted",
      providerAvailable: true,
      instanceExists: false,
      fallbackModelLabel: "默认模型",
    });
    expect(missingInst.model).toBe("gpt-5.3-codex");
    expect(missingInst.unavailable).toBe(true);

    const healthy = resolveRetainedModelState({
      provider: "codex",
      selectedModel: "",
      providerAvailable: true,
      instanceExists: true,
      detectedDefault: "gpt-5.3-codex",
      fallbackModelLabel: "默认模型",
    });
    expect(healthy.model).toBe("gpt-5.3-codex");
    expect(healthy.unavailable).toBe(false);
  });
});

describe("matchesModelSearch & formatApiModelLabel", () => {
  it("matches api/name/model composite queries as well as name or model fragments", () => {
    const opt = {
      id: "deepseek-reasoner",
      name: "DeepSeek (deepseek-reasoner)",
      profileName: "DeepSeek",
    };
    expect(matchesModelSearch(opt, "api/deepseek/deepseek-reasoner", true)).toBe(true);
    expect(matchesModelSearch(opt, "api/deepseek", true)).toBe(true);
    expect(matchesModelSearch(opt, "api/deepseek-reasoner", true)).toBe(true);
    expect(matchesModelSearch(opt, "reasoner", true)).toBe(true);
    expect(matchesModelSearch(opt, "claude", true)).toBe(false);
  });

  it("formats API labels cleanly without double slashes", () => {
    expect(formatApiModelLabel("OpenRouter", "anthropic/claude-sonnet-4")).toBe(
      "api/OpenRouter/anthropic/claude-sonnet-4",
    );
    expect(formatApiModelLabel("  ", "gpt-4o-mini")).toBe("api/gpt-4o-mini");
    expect(formatApiModelLabel("OpenRouter", "")).toBe("api/OpenRouter");
  });
});
