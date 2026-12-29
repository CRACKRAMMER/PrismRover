import type { ContextAttachment } from "@prism-rover/protocol";

export function needsChartRole(
  attachments: readonly ContextAttachment[] | undefined,
  roleId?: string,
) {
  return !roleId?.startsWith("bi.") && !!attachments?.some(
    a => a.type === "extension" && a.extension?.key === "bi.selection",
  );
}

export type PromptMenuKind = "at" | "workbench" | "agent" | "project" | "skill" | "expand" | "pr";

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

/** An explicit modified send wins over alternative delivery shortcuts only in the editor. */
export function modifierSend(event: Pick<KeyboardEvent,"key"|"altKey"|"shiftKey"|"metaKey"|"ctrlKey">,
  mac:boolean, preference:"enter"|"modEnter"){
  return preference==="modEnter" && event.key==="Enter" && !event.shiftKey && !event.altKey &&
    (mac?event.metaKey&&!event.ctrlKey:event.ctrlKey&&!event.metaKey);
}

export interface EnterSubmitState {
  sendKey?: "enter" | "modEnter";
  modified?: boolean;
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
  if(s.sendKey==="modEnter")return !!s.modified;
  if (s.modified || s.isMobileOS || s.softwareKeyboardOpen) return false;
  if (s.inCodeBlock || s.inListItem) return false;
  return true;
}

export interface TriggerKeys {
  at: string;
  workbench: string;
  agent: string;
  project: string;
  skill?: string;
  expand?: string;
  pr?: string;
}

export const defaultPrefixes = {
  at: "@", project: "@", agent: "/", skill: "$", expand: ":", pr: "#", workbench: "!", upload: "Ctrl+U",
};
type Prefixes = typeof defaultPrefixes;
const punctuation = (value: string) => value?.length === 1 && /^[^\s\p{L}\p{N}\x60\\]$/u.test(value);

export function validPrefixes({ upload, ...keys }: Prefixes): boolean {
  const unique = new Set(Object.values(keys));
  return Object.values(keys).every(punctuation)
    && unique.size === Object.keys(keys).length - Number(keys.at === keys.project)
    && /^(?:(?:Ctrl|Shift|Alt)\+)+[A-Z0-9]$/.test(upload);
}

// No eager write. Users with saved v2 keys keep them (including "$" and "#").
// References share a menu by default. All other entries are unambiguous.
export function migratePrefixes(saved: (TriggerKeys & {upload:string}) | undefined, prefix: string): Prefixes {
  const used = new Set<string>();
  const take = (candidate: string, fallback: string) => {
    const key = [candidate, fallback, "%","&","~","^","=",";","|","*"].find(s => punctuation(s) && !used.has(s))!;
    used.add(key);
    return key;
  };
  const workbench = take(saved?.workbench || prefix, "!");
  const at = take(saved?.at || "@", "@");
  const agent = take(saved?.agent || "/", "/");
  const project = !saved || saved.project === at ? at : take(saved.project, "%");
  const skill = take(saved?.skill || "$", "$");
  const expand = take(saved?.expand || ":", ":");
  const pr = take(saved?.pr || "#", "#");
  return {at, project, agent, skill, expand, pr, workbench, upload:saved?.upload || defaultPrefixes.upload};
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
  canLookUpPr?: boolean;
}): DetectedTrigger | null {
  const { textBeforeCaret, selectionEmpty, inCodeBlock, inInlineCode, keys, hasMatchingProjectChat } =
    params;
  if (!selectionEmpty || inCodeBlock || inInlineCode) return null;

  const word = textBeforeCaret.match(/\S+$/)?.[0] ?? "";
  if (!word) return null;

  const menus = ["at", "workbench", "project", "agent", "skill", "expand", "pr"] as const;
  const candidates = new Map<string, PromptMenuKind>();
  for (const name of menus) {
    const key = keys[name];
    if (key && !candidates.has(key)) candidates.set(key, name);
  }
  const boundary = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}，。？！；：、（【(]$/u;
  let start = 0;
  if (!candidates.has(word[0])) {
    // Avoid emails, dates, shell variables, drive names and directory separators.
    start = -1;
    for (let i = word.length - 1; i > 0; i--) {
      if (candidates.has(word[i]) && boundary.test(word[i-1])) {
        start = i;
        break;
      }
    }
    if (start < 0 || /[:/\\@]/.test(word.slice(0, start))) return null;
  }
  const part = word.slice(start);
  const menu = candidates.get(part[0]);
  if (!menu) return null;
  const query = part.slice(1);
  if (query.includes(part[0])) return null;
  if (menu !== "at" && /[/\\]/.test(query)) return null;
  if (menu === "at" && /[:\\]/.test(query)) return null;
  if (menu === "pr" && (!params.canLookUpPr || !/^[1-9]\d{0,8}$/.test(query))) return null;
  if (menu === "project" && (/^\d/.test(query) || !hasMatchingProjectChat(query.toLowerCase()))) return null;
  if (menu === "skill" || menu === "expand") {
    if (query && !/^[\p{L}_][\p{L}\p{N}_.-]*$/u.test(query)) return null;
    if (part.startsWith("$") && /^[A-Z_][A-Z_\d]*$/.test(query)) return null;
  }
  return { menu, query, tokenLength: part.length };
}

// Adopted and legacy session snapshots may lack a title or an update timestamp.
export function chatMention<T extends {title?: string; updatedAt?: string}>(
  chat: T, project: string, branch?: string, host?: string,
) {
  const title = typeof chat.title === "string" ? chat.title.trim() : "";
  const hint = branch && title.endsWith(" · " + branch)
    ? title : [title, branch].filter(Boolean).join(" · ");
  const recency = typeof chat.updatedAt === "string" ? chat.updatedAt : "";
  return {chat, project, hint, recency, keywords: [project, hint, host].filter(Boolean).join(" ").toLowerCase()};
}

/** A send button or IME can commit text before a command suggestion is picked.
 * Only interpret a whole leading command or an explicit terminal command.
 * Selected command chips carry their own intent regardless of later key edits. */
export function isInterviewCommand(text: string, keys: TriggerKeys): boolean {
  const raw = text.trim();
  const first = raw.split(/\s+/, 1)[0];
  if ([keys.workbench, keys.agent].some(key => first === key + "grill-me")) return true;
  if (!raw.endsWith("grill-me") || /[\n\x60]/u.test(raw)) return false;
  const tail = detectInlineCommandTrigger({
    textBeforeCaret: raw, selectionEmpty: true, inCodeBlock: false,
    inInlineCode: false, keys, hasMatchingProjectChat: () => false,
  });
  return !!tail && (tail.menu === "workbench" || tail.menu === "agent") && tail.query === "grill-me";
}
