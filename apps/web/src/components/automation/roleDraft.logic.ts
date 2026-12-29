import type { BotConfig } from "@prism-rover/protocol";

export interface RoleDraft {
  id?: string;
  updatedAt?: string;
  threadId?: string;
  name: string;
  description: string;
  icon: string;
  systemPrompt: string;
  repoId: string;
  provider: string;
  model: string;
  profileId: string;
  policy: BotConfig["policy"];
  enabled: boolean;
  firstPrompt: string;
}

export function acceptsRole(value: object): value is RoleDraft {
  const v = value as Record<string, unknown>;
  return (
    [
      "name",
      "description",
      "icon",
      "systemPrompt",
      "repoId",
      "provider",
      "model",
      "profileId",
      "firstPrompt",
    ].every((k) => typeof v[k] === "string") &&
    typeof v.enabled === "boolean" &&
    (v.policy === "request_review" || v.policy === "auto" || v.policy === "turbo") &&
    ((v.id === undefined && v.updatedAt === undefined && v.threadId === undefined) ||
      (typeof v.id === "string" &&
        !!v.id &&
        typeof v.updatedAt === "string" &&
        !!v.updatedAt &&
        (v.threadId === undefined || typeof v.threadId === "string")))
  );
}

export function roleDefinition(v: RoleDraft) {
  // Drafts have additional fields. Persist only the definition, never a
  // suggested first request, runtime thread or an implicit trigger.
  return {
    id: v.id,
    updatedAt: v.updatedAt,
    name: v.name.trim(),
    description: v.description.trim(),
    icon: v.icon,
    systemPrompt: v.systemPrompt.trim(),
    repoId: v.repoId,
    provider: v.provider,
    model: v.model,
    profileId: v.provider === "api" ? v.profileId : "",
    policy: v.policy,
    enabled: v.enabled,
  };
}

export const roleDraftName = (v: RoleDraft) => v.name.trim();

export function roleCopy(v: RoleDraft): RoleDraft {
  return { ...v, id: undefined, updatedAt: undefined, threadId: undefined, enabled: false };
}
