export type PromptMenuKind = "at" | "workbench" | "agent" | "project";

export interface HistoryNavBoundaryState {
  key: "ArrowUp" | "ArrowDown";
  hasSearchMenu: boolean;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  inCodeBlock: boolean;
  selectionEmpty: boolean;
  textContent: string;
  blockIndex: number;
  blockCount: number;
}

/**
 * Determines whether ArrowUp / ArrowDown should step through prompt history.
 * Uses ProseMirror top-level block boundaries (`blockIndex === 0` / `>= blockCount - 1`)
 * so pressing ArrowUp repeatedly works even when the caret lands at the end of a restored line.
 */
export function shouldTriggerHistoryNav(s: HistoryNavBoundaryState): boolean {
  if (
    s.hasSearchMenu ||
    s.altKey ||
    s.ctrlKey ||
    s.metaKey ||
    s.shiftKey ||
    s.inCodeBlock ||
    !s.selectionEmpty
  ) {
    return false;
  }
  if (!s.textContent.trim()) return true;
  const isFirstBlock = s.blockIndex === 0;
  const isLastBlock = s.blockIndex >= s.blockCount - 1;
  return s.key === "ArrowUp" ? isFirstBlock : isLastBlock;
}

export interface EnterSubmitState {
  key: string;
  shiftKey: boolean;
  isComposing: boolean;
  keyCode: number;
  msSinceCompositionEnd: number;
  isMobileOS: boolean;
  softwareKeyboardOpen: boolean;
  inCodeBlock: boolean;
  inListItem: boolean;
}

export function shouldSubmitOnEnter(s: EnterSubmitState): boolean {
  if (s.key !== "Enter" || s.shiftKey) return false;
  if (s.isComposing || s.keyCode === 229) return false;
  // Guard against macOS/Linux CJK IME emitting Enter right after compositionend.
  if (s.msSinceCompositionEnd < 40) return false;
  if (s.isMobileOS || s.softwareKeyboardOpen) return false;
  if (s.inCodeBlock || s.inListItem) return false;
  return true;
}

export interface TriggerKeys {
  at: string;
  workbench: string;
  agent: string;
  project: string;
}

export interface DetectedTrigger {
  menu: PromptMenuKind;
  query: string;
  tokenLength: number;
}

export function detectInlineCommandTrigger(params: {
  textBeforeCaret: string;
  selectionEmpty: boolean;
  inCodeBlock: boolean;
  inInlineCode: boolean;
  keys: TriggerKeys;
  hasMatchingProjectChat: (queryLower: string) => boolean;
}): DetectedTrigger | null {
  const { textBeforeCaret, selectionEmpty, inCodeBlock, inInlineCode, keys, hasMatchingProjectChat } =
    params;
  if (!selectionEmpty || inCodeBlock || inInlineCode) return null;

  const word = textBeforeCaret.match(/\S+$/)?.[0] ?? "";
  if (!word) return null;

  const slash = word.lastIndexOf(keys.agent);
  // Allow commands after prose, including CJK without a separating space.
  // Do not steal URLs, directory completions or a second slash.
  const inline =
    slash > 0 &&
    !word.startsWith(keys.at) &&
    !word.startsWith(keys.project) &&
    !word.slice(0, slash).includes(keys.agent) &&
    !/[.:\\]$/.test(word.slice(0, slash));

  const projectAt = word.lastIndexOf(keys.project);
  const inlineProject =
    projectAt > 0 &&
    /[\p{Script=Han}，。；：、（]$/u.test(word.slice(0, projectAt)) &&
    !word.startsWith(keys.at) &&
    !word.includes(keys.agent);

  const part = inline
    ? word.slice(slash)
    : inlineProject
      ? word.slice(projectAt)
      : word;

  const menu = (["at", "workbench", "project", "agent"] as const).find(
    (k) => part && part[0] === keys[k],
  );
  if (!menu) return null;

  const query = part.slice(1);
  if (menu === "agent" && (query.includes(keys.agent) || query.includes("\\"))) {
    return null;
  }
  if (
    menu === "project" &&
    (/^\d/.test(query) ||
      query.includes(keys.project) ||
      !hasMatchingProjectChat(query.toLowerCase()))
  ) {
    return null;
  }
  return { menu, query, tokenLength: part.length };
}
