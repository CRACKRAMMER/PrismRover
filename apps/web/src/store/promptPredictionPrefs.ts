import { create } from "zustand";
import { LocalDrafts } from "./persistent";

export interface PromptPredictionPrefs {
  enabled: boolean;
  modelEnhanced: boolean;
}

const storage = new LocalDrafts<PromptPredictionPrefs>(
  "prompt-prediction",
  (v) => typeof v.enabled === "boolean" && typeof v.modelEnhanced === "boolean",
);

const initial = storage.get("default") ?? {
  enabled: true,
  modelEnhanced: false,
};

export const usePromptPredictionPrefs = create<
  PromptPredictionPrefs & {
    setEnabled: (enabled: boolean) => void;
    setModelEnhanced: (modelEnhanced: boolean) => void;
  }
>((set, get) => ({
  ...initial,
  setEnabled: (enabled) => {
    const next = { enabled, modelEnhanced: enabled ? get().modelEnhanced : false };
    storage.set("default", next);
    set(next);
  },
  setModelEnhanced: (modelEnhanced) => {
    const next = { enabled: get().enabled || modelEnhanced, modelEnhanced };
    storage.set("default", next);
    set(next);
  },
}));
