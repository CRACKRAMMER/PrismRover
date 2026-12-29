import { describe, expect, it } from "vitest";
import { targetOf, targetsReceiver } from "./draftTarget.logic";
import { exchangeDraft } from "./promptStash.logic";

describe("draft destinations", () => {
  const first = {
    provider: "api",
    profileId: "p",
    model: "m",
    instanceId: "i",
    reasoningEffort: "high",
  };
  const destination = targetOf(first);
  it("includes provider, model, instance and profile but ignores effort", () => {
    expect(
      targetsReceiver(destination, { ...first, reasoningEffort: "medium" }),
    ).toBe(true);
    for (const key of ["provider", "model", "profileId", "instanceId"])
      expect(targetsReceiver(destination, { ...first, [key]: "other" })).toBe(
        false,
      );
    expect(
      targetsReceiver(targetOf({ provider: "cli" }), {
        provider: "cli",
        profileId: "",
        instanceId: "",
        model: "",
      }),
    ).toBe(true);
    expect(
      targetsReceiver(
        { ...destination, selection: { model: 42 as unknown as string } },
        first,
      ),
    ).toBe(false);
  });
  it("keeps a separate intended recipient on every stashed draft, even after a swap", () => {
    const a = {
      text: "first",
      attachments: [],
      mode: "execute" as const,
      draftTarget: destination,
    };
    const b = {
      ...a,
      text: "second",
      draftTarget: targetOf({ ...first, instanceId: "other" }),
    };
    const saved = exchangeDraft("thread", [], a, { kind: "add" }, "a", "now")!;
    expect(saved.active.draftTarget).toBeUndefined();
    const swapped = exchangeDraft(
      "thread",
      saved.entries,
      b,
      { kind: "restore", id: "a" },
      "b",
      "now",
    )!;
    expect(swapped.active).toEqual(a);
    expect(swapped.entries[0].draftTarget).toEqual(b.draftTarget);
  });
});
