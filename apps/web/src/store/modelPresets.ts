import { create } from "zustand";
import type { AgentProvider } from "@prism-rover/protocol";

export interface ModelPreset {
  id: string;
  name: string;
  nameZh?: string;
  nameEn?: string;
  builtin?: boolean;
  provider?: AgentProvider;
  model?: string;
  profileId?: string;
  instanceId?: string;
  reasoningEffort?: string;
  mode?: "plan";
  host?: string;
}

const STORAGE_KEY = "prismrover.modelPresets.v1";

export const BUILTIN_MODEL_PRESETS: readonly ModelPreset[] = [
  {
    id: "builtin:deep_think",
    name: "深度思考",
    nameZh: "深度思考",
    nameEn: "Deep Thinking",
    builtin: true,
    reasoningEffort: "high",
  },
  {
    id: "builtin:fast_fix",
    name: "快速修复",
    nameZh: "快速修复",
    nameEn: "Fast Fix",
    builtin: true,
    reasoningEffort: "low",
  },
  {
    id: "builtin:plan_review",
    name: "审阅规划",
    nameZh: "审阅规划",
    nameEn: "Review & Plan",
    builtin: true,
    reasoningEffort: "medium",
    mode: "plan",
  },
];

export function getPresetDisplayName(preset: ModelPreset, zh: boolean): string {
  if (zh && preset.nameZh) return preset.nameZh;
  if (!zh && preset.nameEn) return preset.nameEn;
  return preset.name;
}

export function getBuiltinModelPresets(zh: boolean): ModelPreset[] {
  return BUILTIN_MODEL_PRESETS.map((preset) => ({
    ...preset,
    name: getPresetDisplayName(preset, zh),
  }));
}

export function loadCustomPresets(rawJson: string | null | undefined): ModelPreset[] {
  if (!rawJson) return [];
  try {
    const parsed = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return [];
    const out: ModelPreset[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      if (!item || typeof item !== "object" || item.builtin || typeof item.id !== "string" ||
          !item.id.trim() || item.id.startsWith("builtin:") || seen.has(item.id) ||
          typeof item.name !== "string" || !item.name.trim()) continue;
      const keys = ["id", "name", "host", "provider", "profileId", "instanceId", "model", "reasoningEffort"] as const;
      if (keys.some(k => item[k] != null && (typeof item[k] !== "string" ||
          item[k].length > 512 || /[\x00-\x1f\x7f]/.test(item[k])))) continue;
      // Presets are display preferences. Never import authorization or run mode.
      const entry = Object.fromEntries(keys.filter(k => item[k] != null).map(k => [k,item[k]])) as unknown as ModelPreset;
      seen.add(item.id);
      out.push(entry);
      if (out.length === 100) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function addCustomPreset(
  existing: readonly ModelPreset[],
  input: Omit<ModelPreset, "id" | "builtin"> & { id?: string },
): ModelPreset[] {
  const name = input.name.trim().slice(0, 120);
  if (!name) return [...existing];
  const id = input.id?.trim() || `preset_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const entry: ModelPreset = {
    ...input,
    id,
    name,
    builtin: false,
  };
  return [entry, ...existing.filter((p) => p.id !== id && (p.name !== name || p.host !== input.host))].slice(0,100);
}

export function removeCustomPreset(
  existing: readonly ModelPreset[],
  id: string,
): ModelPreset[] {
  return existing.filter((p) => p.id !== id || !!p.builtin);
}

function readStorage(): ModelPreset[] {
  try { return loadCustomPresets(window.localStorage.getItem(STORAGE_KEY)); } catch { return []; }
}

function writeStorage(list: readonly ModelPreset[]) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(list));
  } catch {
    /* ignore quota errors */
  }
}

interface ModelPresetsState {
  customPresets: ModelPreset[];
  savePreset: (input: Omit<ModelPreset, "id" | "builtin">) => ModelPreset | null;
  deletePreset: (id: string) => void;
}

export const useModelPresets = create<ModelPresetsState>((set) => ({
  customPresets: readStorage(),
  savePreset: (input) => {
    const trimmed = input.name.trim();
    if (!trimmed) return null;
    let created: ModelPreset | null = null;
    set((s) => {
      const next = addCustomPreset(s.customPresets, { ...input, name: trimmed });
      created = next[0] ?? null;
      writeStorage(next);
      return { customPresets: next };
    });
    return created;
  },
  deletePreset: (id) =>
    set((s) => {
      const next = removeCustomPreset(s.customPresets, id);
      writeStorage(next);
      return { customPresets: next };
    }),
}));
