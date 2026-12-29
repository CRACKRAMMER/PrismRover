import type { PluginCatalog } from "@prism-rover/protocol";
import { pendingCatalogReads } from "@/components/plugins/plugin.logic";

const refreshed = "prismrover-catalog-changed";
export const pending = pendingCatalogReads<PluginCatalog>();
export const refreshCatalog = (revoked?: string) => {
  pending.invalidate();
  window.dispatchEvent(new CustomEvent(refreshed, { detail: revoked }));
};
export function onChange(listener: (id?: string) => void) {
  const handle = (event: Event) =>
    listener((event as CustomEvent<string>).detail);
  window.addEventListener(refreshed, handle);
  return () => window.removeEventListener(refreshed, handle);
}
