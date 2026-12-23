export interface PromptHistoryState {
  cursor: number | null;
  draft: string;
}

export interface PromptHistoryStep {
  cursor: number | null;
  draft: string;
  text: string;
}

/**
 * Deduplicate consecutive identical prompts (preserving order, oldest -> newest)
 * and strip empty/whitespace-only entries.
 */
export function buildPromptHistory(rawEntries: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of rawEntries) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (out.length > 0 && out[out.length - 1] === trimmed) continue;
    out.push(trimmed);
  }
  return out;
}

/**
 * Navigate per-thread sent prompt history with Up/Down arrows on an empty or
 * history-browsing composer. Preserves the user's unsent draft when stepping up
 * from the bottom and restores it when stepping back down past the newest entry.
 */
export function navigatePromptHistory(params: {
  entries: readonly string[];
  state: PromptHistoryState;
  currentText: string;
  direction: "up" | "down";
}): PromptHistoryStep | null {
  const { entries, state, currentText, direction } = params;
  if (entries.length === 0) return null;

  if (direction === "up") {
    if (state.cursor === null) {
      const nextCursor = entries.length - 1;
      return {
        cursor: nextCursor,
        draft: currentText,
        text: entries[nextCursor],
      };
    }
    const nextCursor = Math.max(0, state.cursor - 1);
    return {
      cursor: nextCursor,
      draft: state.draft,
      text: entries[nextCursor],
    };
  }

  // direction === "down"
  if (state.cursor === null) return null;
  if (state.cursor < entries.length - 1) {
    const nextCursor = state.cursor + 1;
    return {
      cursor: nextCursor,
      draft: state.draft,
      text: entries[nextCursor],
    };
  }
  return {
    cursor: null,
    draft: "",
    text: state.draft,
  };
}
