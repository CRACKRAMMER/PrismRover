import { create } from "zustand";
import { LocalDrafts } from "./persistent";

export type SavedModel = { id: string; profileId?: string };
const ids = new LocalDrafts<{ models: SavedModel[] }>(
  "model-catalog",
  (v) =>
    Array.isArray(v.models) && v.models.every((m) => typeof m?.id === "string"),
);
const empty: SavedModel[] = [];
export const useModelSettings = create(() => ({ revision: 0, provider: "" }));
export function useConfiguredModels(host: string | null, provider: string) {
  const key = JSON.stringify([host, provider]);
  useModelSettings((s) => s.revision);
  const models = ids.get(key)?.models ?? empty;
  function save(next: SavedModel[]) {
    ids.set(key, { models: next });
    useModelSettings.setState((s) => ({ revision: s.revision + 1 }));
  }
  return { models, save };
}
