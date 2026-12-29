import type { ApiProfile, ProviderInstance } from "@prism-rover/protocol";

export interface CatalogOption {
  id: string;
  name?: string;
  profileId?: string;
  profileName?: string;
  instanceId?: string;
  instanceName?: string;
  reasoningEfforts?: string[];
  isDefault?: boolean;
}
type Instance = Pick<
  ProviderInstance,
  "id" | "enabled" | "apiProfileId" | "driver"
>;
type Profile = Pick<ApiProfile, "id" | "name" | "model">;

// Host mirrors are implicit default bindings. Treat an absent legacy instance
// ID and its mirror as one selection but keep every named instance distinct.
export function namedInstance(id?: string) {
  return id && !id.startsWith("inst_default_") && !id.startsWith("inst_api_")
    ? id
    : "";
}

export function profileAvailable(id: string, instances: readonly Instance[]) {
  return !instances.some(
    (i) =>
      i.id === "inst_api_" + id &&
      (!i.enabled || i.driver !== "api" || i.apiProfileId !== id),
  );
}

export function mergeCatalog(
  provider: string,
  instanceId: string | undefined,
  remote: CatalogOption[],
  saved: CatalogOption[],
  profiles: Profile[],
  instances: Instance[],
): CatalogOption[] {
  const api = provider === "api";
  const selected = instances.find((i) => i.id === instanceId);
  const implicit = instances.find((i) => i.id === "inst_default_" + provider);
  if (instanceId && (!selected?.enabled || selected.driver !== provider))
    return [];
  if (!instanceId && implicit && !implicit.enabled) return [];
  const options: CatalogOption[] = [];
  const seen = new Set<string>();
  const byId = new Map(
    profiles
      .filter((p) => profileAvailable(p.id, instances))
      .map((p) => [p.id, p]),
  );
  const add = (item: CatalogOption, live = false) => {
    const profile = item.profileId ? byId.get(item.profileId) : undefined;
    if (api && (!profile || (selected && selected.apiProfileId !== profile.id)))
      return;
    if (
      item.instanceId &&
      namedInstance(item.instanceId) !== namedInstance(instanceId)
    )
      return;
    if (!item.id.trim()) return;
    const key = JSON.stringify([item.profileId || "", item.id]);
    if (seen.has(key)) return;
    seen.add(key);
    options.push({
      ...item,
      profileName: item.profileName || profile?.name,
      instanceId: instanceId || namedInstance(item.instanceId) || undefined,
      // Empty effort lists are omitted on the wire. A Pi model without
      // thinking support must not inherit the provider-wide menu.
      reasoningEfforts:
        provider === "pi" && live
          ? (item.reasoningEfforts ?? [])
          : item.reasoningEfforts,
    });
  };
  remote.forEach((o) => add(o, true));
  if (api || !namedInstance(instanceId)) saved.forEach((o) => add(o));
  if (api)
    for (const p of byId.values()) {
      const model = p.model.trim();
      if (model)
        add({
          id: model,
          name: p.name + " (" + model + ")",
          profileId: p.id,
          profileName: p.name,
          isDefault: true,
        });
    }
  return options;
}
