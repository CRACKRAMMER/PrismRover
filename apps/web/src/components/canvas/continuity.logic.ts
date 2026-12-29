import type {
  ContinuationAccess,
  ContinuationSnapshot,
  DraftPart,
  ReadingTarget,
} from "@prism-rover/protocol";
import type { Draft } from "@/store/promptStash.logic";
import type { DocumentTab } from "@/store/documents";

export type ChatSnapshot = Extract<ContinuationSnapshot, { kind: "chat" }>;
export type ReadingSnapshot = Extract<
  ContinuationSnapshot,
  { kind: "reading" }
>;

export function sameAccess(a?: ContinuationAccess, b?: ContinuationAccess) {
  return (
    !!a &&
    !!b &&
    a.threadId === b.threadId &&
    a.epoch === b.epoch &&
    a.scopeId === b.scopeId
  );
}

// Never serialize the editor document, attachment object, its name, or its grant.
export function draftSnapshot(d: Draft): ChatSnapshot | undefined {
  const parts: DraftPart[] = [];
  const included = new Set<string>();
  let index = 0;
  for (const match of d.text.matchAll(/\[\[ref:([a-zA-Z0-9_-]+)\]\]/g)) {
    if (match.index > index)
      parts.push({ kind: "text", value: d.text.slice(index, match.index) });
    included.add(match[1]);
    parts.push({ kind: "missing" });
    index = match.index + match[0].length;
  }
  if (index < d.text.length)
    parts.push({ kind: "text", value: d.text.slice(index) });
  for (const a of d.attachments)
    if (!a.refId || !included.has(a.refId)) parts.push({ kind: "missing" });
  if (
    !parts.length ||
    parts.some((p) => p.kind === "text" && p.value.includes("[[ref:"))
  )
    return;
  return { kind: "chat", mode: d.mode, parts };
}
export function renderDraft(chat: ChatSnapshot, zh: boolean) {
  return chat.parts
    .map((p) =>
      p.kind === "text"
        ? p.value
        : zh
          ? "〔请重新添加附件〕"
          : "[Reattach here]",
    )
    .join("");
}
export function readableTab(tab: DocumentTab, scope: string, threadId: string) {
  return (
    tab.scope === scope &&
    !tab.local &&
    !tab.folderId &&
    (!tab.ownerThreadId || tab.ownerThreadId === threadId)
  );
}
export function reading(
  tabs: DocumentTab[],
  panels: string[],
  scope: string,
  threadId: string,
  eventId?: number,
): ReadingSnapshot {
  const unique = new Map<string, ReadingTarget>();
  const add = (v: ReadingTarget) => unique.set(JSON.stringify(v), v);
  for (const panel of panels) {
    if (panel === "diff") add({ kind: "changes" });
    if (panel === "files") add({ kind: "files" });
    if (panel === "pty") add({ kind: "terminal" });
  }
  for (const tab of tabs) {
    if (!readableTab(tab, scope, threadId) || unique.size >= 20) continue;
    if (tab.kind === "file") add({ kind: "file", path: tab.path });
    if (tab.kind === "plan" && tab.threadId === threadId && tab.turn)
      add({ kind: "plan", turn: tab.turn });
  }
  return { kind: "reading", eventId, tabs: Array.from(unique.values()) };
}

export type FileSnapshot = Extract<
  ContinuationSnapshot,
  { kind: "document" | "sheet" }
>;

export function sharedFileDraft(
  path: string,
  draft?: import("@/store/documents").Draft,
): FileSnapshot | undefined {
  if (!draft?.revision || draft.extension) return;
  const baseRevision = draft.revision;
  if (draft.edits?.kind === "sheet") {
    if (!/\.(?:csv|tsv|xlsx)$/i.test(path) || !draft.edits.data.length) return;
    return { kind: "sheet", path, baseRevision, cells: draft.edits.data };
  }
  if (!draft.edits)
    return { kind: "document", path, baseRevision, text: draft.content };
}

export function cellLabel(key: string, zh: boolean) {
  const [sheet, row, col] = key.split(":").map(Number);
  let letters = "";
  for (let c = col + 1; c > 0 && c <= 256; c = Math.floor((c - 1) / 26)) {
    letters = String.fromCharCode(65 + ((c - 1) % 26)) + letters;
  }
  return (zh ? "表 " : "Sheet ") + (sheet + 1) + " · " + letters + (row + 1);
}

// The delimited text exporter preserves cell text verbatim. Avoid promoting
// another device's untrusted expression into an executable spreadsheet.
export function unsafeSheetCells(snapshot: FileSnapshot) {
  return (
    snapshot.kind === "sheet" &&
    /\.(?:csv|tsv)$/i.test(snapshot.path) &&
    snapshot.cells.some(([, value]) => {
      const text = value.trimStart();
      return (
        /^[=+\-@＝＋－＠]/.test(text) &&
        !/^[+-]\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(text)
      );
    })
  );
}
