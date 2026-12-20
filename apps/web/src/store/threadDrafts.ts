import type { ContextAttachment } from "@prism-rover/protocol";

import { LocalDrafts } from "./persistent";
export const threadDrafts = new LocalDrafts<{
  text: string;
  doc?: import("@tiptap/core").JSONContent;
  grillMe?: boolean;
  mode: "plan" | "execute";
  attachments: ContextAttachment[];
  previous?: {
    message: import("@/components/canvas/PromptExtras").Message;
    mode: "plan" | "execute";
  };
}>(
  "messages",
  (v) =>
    typeof v.text === "string" &&
    Array.isArray(v.attachments) &&
    ["plan", "execute"].includes(v.mode ?? ""),
);

// Substitute labels before truncating so titles never expose internal IDs,
// attachment bodies or half of a UTF-16 character.
export function promptTitle(prompt: {
  text: string;
  attachments?: ContextAttachment[];
}) {
  const labels = new Map(prompt.attachments?.map((a) => [a.refId, a.label]));
  const first = prompt.text
    .replace(/\[\[ref:([a-z0-9]+)\]\]/g, (_raw, id) => labels.get(id) ?? "")
    .trim()
    .split(/\r?\n/, 1)[0]
    .replace(/\s+/g, " ");
  return Array.from(first).slice(0, 55).join("");
}
