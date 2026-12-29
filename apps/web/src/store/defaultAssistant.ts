import { create } from "zustand";
import { LocalDrafts } from "./persistent";

type DefaultTarget = { agent: string; selection: { model?: string; profileId?: string } };
const defaults = new LocalDrafts<DefaultTarget>(
  "new-chat-assistant",
  (v) =>
    typeof v.agent === "string" &&
    !!v.agent &&
    typeof v.selection === "object" &&
    !!v.selection &&
    [v.selection.model, v.selection.profileId].every(
      (x) => x === undefined || typeof x === "string",
    ),
);
const version = create(() => ({ n: 0 }));
function changed() {
  version.setState((s) => ({ n: s.n + 1 }));
}
defaults.subscribe(changed);

export function getAssistantDefault(host?: string | null) {
  return host ? defaults.get(host) : undefined;
}
export function useAssistantDefault(host?: string | null) {
  version((s) => s.n);
  return getAssistantDefault(host);
}
export function setAssistantDefault(host: string, value?: DefaultTarget) {
  if (!value) defaults.delete(host);
  else if (!defaults.tryPersist(host, value)) return false;
  changed();
  return true;
}
