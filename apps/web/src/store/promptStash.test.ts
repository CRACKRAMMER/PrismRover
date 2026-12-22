import { beforeEach, describe, expect, it } from "vitest";
import { MAX_PROMPT_STASH_ENTRIES, usePromptStash } from "./promptStash";

describe("usePromptStash", () => {
  beforeEach(() => {
    usePromptStash.setState({ entries: [] });
  });

  it("stashes, pops, and caps entries cleanly while rejecting empty drafts", () => {
    const store = usePromptStash.getState();
    expect(
      store.stash({
        scopeKey: "s1",
        text: "   ",
        attachments: [],
        mode: "execute",
      }),
    ).toBeNull();

    const first = store.stash({
      scopeKey: "s1",
      text: "Refactor [[ref:r1]] carefully",
      attachments: [{ type: "terminal", label: "zsh (12L)", refId: "r1", snippet: "err" }],
      mode: "plan",
    });
    expect(first).not.toBeNull();
    expect(first?.preview).toBe("Refactor carefully");
    expect(usePromptStash.getState().entries).toHaveLength(1);

    const popped = usePromptStash.getState().pop(first!.id);
    expect(popped?.mode).toBe("plan");
    expect(popped?.attachments).toHaveLength(1);
    expect(usePromptStash.getState().entries).toHaveLength(0);

    for (let i = 0; i < MAX_PROMPT_STASH_ENTRIES + 5; i++) {
      usePromptStash.getState().stash({
        scopeKey: "s1",
        text: `draft ${i}`,
        attachments: [],
        mode: "execute",
      });
    }
    expect(usePromptStash.getState().entries).toHaveLength(MAX_PROMPT_STASH_ENTRIES);
    expect(usePromptStash.getState().entries[0].preview).toBe(
      `draft ${MAX_PROMPT_STASH_ENTRIES + 4}`,
    );
  });
});
