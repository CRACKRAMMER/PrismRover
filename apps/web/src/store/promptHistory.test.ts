import { describe, expect, it } from "vitest";
import { buildPromptHistory, navigatePromptHistory } from "./promptHistory";

describe("promptHistory", () => {
  it("deduplicates consecutive identical prompts and skips blank entries", () => {
    expect(buildPromptHistory(["  ", "first", "first", "second", "first"])).toEqual([
      "first",
      "second",
      "first",
    ]);
  });

  it("navigates up through history, clamps at oldest, and restores draft on down", () => {
    const entries = ["oldest", "middle", "newest"];
    const step1 = navigatePromptHistory({
      entries,
      state: { cursor: null, draft: "" },
      currentText: "",
      direction: "up",
    });
    expect(step1).toEqual({ cursor: 2, draft: "", text: "newest" });

    const step2 = navigatePromptHistory({
      entries,
      state: { cursor: step1!.cursor, draft: step1!.draft },
      currentText: step1!.text,
      direction: "up",
    });
    expect(step2).toEqual({ cursor: 1, draft: "", text: "middle" });

    const step3 = navigatePromptHistory({
      entries,
      state: { cursor: step2!.cursor, draft: step2!.draft },
      currentText: step2!.text,
      direction: "up",
    });
    expect(step3).toEqual({ cursor: 0, draft: "", text: "oldest" });

    // Clamped at 0
    const stepClamped = navigatePromptHistory({
      entries,
      state: { cursor: 0, draft: "" },
      currentText: "oldest",
      direction: "up",
    });
    expect(stepClamped).toEqual({ cursor: 0, draft: "", text: "oldest" });

    // Step down back to middle -> newest -> original draft
    const down1 = navigatePromptHistory({
      entries,
      state: { cursor: 0, draft: "unsent draft" },
      currentText: "oldest",
      direction: "down",
    });
    expect(down1).toEqual({ cursor: 1, draft: "unsent draft", text: "middle" });

    const downRestored = navigatePromptHistory({
      entries,
      state: { cursor: 2, draft: "unsent draft" },
      currentText: "newest",
      direction: "down",
    });
    expect(downRestored).toEqual({ cursor: null, draft: "", text: "unsent draft" });

    // Down when not browsing history returns null
    expect(
      navigatePromptHistory({
        entries,
        state: { cursor: null, draft: "" },
        currentText: "",
        direction: "down",
      }),
    ).toBeNull();
  });
});
