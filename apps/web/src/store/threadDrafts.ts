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
