// Local routing metadata only. Never attach it to the prompt or a shared draft.
export type DraftTarget = {
  provider: string;
  selection: {
    model?: string;
    profileId?: string;
    instanceId?: string;
    reasoningEffort?: string;
  };
};

export type DraftReceiver = DraftTarget["selection"] & { provider: string };

export function targetOf({
  provider,
  model,
  profileId,
  instanceId,
  reasoningEffort,
}: DraftReceiver): DraftTarget {
  return {
    provider,
    selection: { model, profileId, instanceId, reasoningEffort },
  };
}

export function isDraftTarget(value: unknown): value is DraftTarget {
  const t = value as Partial<DraftTarget> | undefined;
  const selection = t?.selection;
  return (
    !!t &&
    typeof t.provider === "string" &&
    !!t.provider &&
    !!selection &&
    typeof selection === "object" &&
    !Array.isArray(selection) &&
    [
      selection.model,
      selection.profileId,
      selection.instanceId,
      selection.reasoningEffort,
    ].every((x) => x === undefined || typeof x === "string")
  );
}

// An effort adjustment doesn't move data to a different model. The daemon
// separately checks the complete receiver, including effort, at dispatch.
export function targetsReceiver(target: DraftTarget, receiver: DraftReceiver) {
  if (!isDraftTarget(target) || target.provider !== receiver.provider)
    return false;
  return (["model", "profileId", "instanceId"] as const).every(
    (key) => (target.selection[key] ?? "") === (receiver[key] ?? ""),
  );
}
