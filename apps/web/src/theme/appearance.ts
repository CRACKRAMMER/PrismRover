import { inspectConfig, type PrismConfig } from "@crackrammer/prism-design-react";
import { presets, titles, type StyleName } from "@crackrammer/prism-design-react/presets";
import { create } from "zustand";

export const names = { rover: "PrismRover", ...titles, custom: "Custom" };
export type Design = keyof typeof names;
export interface Shared {
  style: Design;
  accent?: string;
  config?: PrismConfig;
}
export const choices = {
  density: ["auto", "compact", "default", "comfortable"],
  font: ["auto", "sans", "serif", "mono"],
  motion: ["system", "full", "reduced"],
  terminal: ["auto", "dark", "light", "ocean", "amber"],
  editor: ["auto", "dark", "light", "ocean", "amber"],
} as const;
export const limits = { fontSize: [11, 20], radius: [0, 32], opacity: [65, 100], blur: [0, 32] } as const;
export type Local = { [K in keyof typeof choices]?: (typeof choices)[K][number] } & Partial<
  Record<keyof typeof limits, number>
>;
export interface Appearance {
  shared: Shared;
  local: Local;
  custom?: PrismConfig;
}
export const defaults: Appearance = { shared: { style: "rover" }, local: {} };
export const maxBytes = 65536;
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
export function validatedConfig(raw: unknown) {
  const { config, errors } = inspectConfig(raw);
  if (errors.length) throw Error("prism.json · " + errors.slice(0, 4).join(", "));
  return config;
}
export function validatedShared(raw: unknown): Shared {
  if (!record(raw) || typeof raw.style !== "string" || !Object.hasOwn(names, raw.style)) throw Error("style");
  if (Object.keys(raw).some((k) => !["style", "accent", "config"].includes(k))) throw Error("shared");
  const value: Shared = { style: raw.style as Design };
  if (raw.accent !== undefined) {
    if (typeof raw.accent !== "string" || !/^#[0-9a-f]{6}$/i.test(raw.accent)) throw Error("accent");
    value.accent = raw.accent;
  }
  if (value.style === "custom") value.config = validatedConfig(raw.config);
  else if (raw.config !== undefined) throw Error("config");
  if (new TextEncoder().encode(JSON.stringify(value)).length > maxBytes) throw Error("64 KiB");
  return value;
}
function validatedLocal(raw: unknown): Local {
  if (!record(raw)) throw Error("local");
  const local: Local = {};
  for (const [k, v] of Object.entries(raw)) {
    if (Object.hasOwn(choices, k)) {
      const options: readonly string[] = choices[k as keyof typeof choices];
      if (typeof v !== "string" || !options.includes(v)) throw Error(k);
    } else if (Object.hasOwn(limits, k)) {
      const [min, max] = limits[k as keyof typeof limits];
      if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw Error(k);
    } else throw Error(k);
    Object.assign(local, { [k]: v });
  }
  return local;
}
export function parseAppearance(raw: unknown): Appearance {
  if (!record(raw)) throw Error("appearance");
  const shared = validatedShared(raw.shared);
  return {
    shared,
    local: validatedLocal(raw.local),
    custom: shared.config ?? (raw.custom ? validatedConfig(raw.custom) : undefined),
  };
}
export function importFile(text: string, current: Appearance): Appearance {
  if (new TextEncoder().encode(text).length > maxBytes * 3) throw Error("192 KiB");
  const raw: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
  if (record(raw) && raw.roverAppearance === 1) return parseAppearance(raw);
  const shared = validatedShared({ style: "custom", config: raw });
  return { shared, local: current.local, custom: shared.config };
}
// Keep the backup format independent of sync state and future store fields.
export function exportBackup({ shared, local, custom }: Appearance) {
  return JSON.stringify({ roverAppearance: 1, shared, local, custom: shared.config ? undefined : custom });
}
export function configFor({ shared, local }: Appearance): PrismConfig {
  const base = shared.style === "rover" ? rover : (shared.config ?? presets[shared.style as StyleName]);
  const variables = { ...base.variables };
  if (local.font && local.font !== "auto") variables.font = local.font;
  if (local.radius !== undefined) variables.radius = local.radius;
  if (local.fontSize !== undefined) variables.fontSize = local.fontSize;
  if (shared.accent) {
    for (const key of ["light", "dark"] as const) variables[key] = { ...variables[key], accent: shared.accent };
  }
  return { ...base, variables };
}
const rover: PrismConfig = {
  version: 1,
  variables: {
    light: {
      canvas: "#ffffff",
      surface: "#ffffff",
      accent: "#0284c7",
      text: "#111113",
      muted: "#71717a",
      border: "#e5e5e8",
    },
    dark: {
      canvas: "#0e0e11",
      surface: "#18181d",
      accent: "#38bdf8",
      text: "#f4f4f6",
      muted: "#71717a",
      border: "#2e2e36",
    },
    radius: 8,
    font: "sans",
    height: 31,
  },
};

const prefKey = "prismrover.appearance.v1";
function read(key: string) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? parseAppearance(JSON.parse(raw)) : undefined;
  } catch {
    return undefined;
  }
}
interface AppearanceState {
  saved: Appearance;
  draft?: Appearance;
  previous?: Appearance;
  preview: (draft?: Appearance) => void;
  commit: (next: Appearance) => void;
}
export const useAppearance = create<AppearanceState>((set, get) => ({
  saved: read(prefKey) ?? defaults,
  previous: read(prefKey + ".previous"),
  preview: (draft) => set({ draft }),
  commit: (next) => {
    const saved = parseAppearance(JSON.parse(JSON.stringify(next)));
    const previous = get().saved;
    localStorage.setItem(prefKey + ".previous", JSON.stringify(previous));
    localStorage.setItem(prefKey, JSON.stringify(saved));
    set({ saved, previous, draft: undefined });
  },
}));
export const activeAppearance = (s: AppearanceState) => s.draft ?? s.saved;
