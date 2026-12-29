import { create } from "zustand";
import { LocalDrafts } from "./persistent";

export type SavedModel = { id: string; profileId?: string; name?:string };
const ids = new LocalDrafts<{ models: SavedModel[] }>(
  "model-catalog",
  (v) =>
    Array.isArray(v.models) && v.models.every((m) => typeof m?.id === "string" && (m.name===undefined || typeof m.name==="string")),
);
const empty: SavedModel[] = [];
export const useModelSettings = create(() => ({ revision: 0, provider: "" }));
ids.subscribe(()=>useModelSettings.setState(s=>({revision:s.revision+1})));
export function useConfiguredModels(host: string | null, provider: string) {
  const key = JSON.stringify([host, provider]);
  useModelSettings((s) => s.revision);
  const models = ids.get(key)?.models ?? empty;
  function save(next: SavedModel[]) {
    const latest=ids.readLatest(key)?.models ?? empty;
    if (JSON.stringify(latest)!==JSON.stringify(models)) {
      useModelSettings.setState(s=>({revision:s.revision+1}));
      return false;
    }
    if (!ids.tryPersist(key, {models:next})) return false;
    useModelSettings.setState((s) => ({ revision: s.revision + 1 }));
    return true;
  }
  return { models, save };
}
