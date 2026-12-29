import type { ContextAttachment } from "@prism-rover/protocol";

import { LocalDrafts } from "./persistent";
import { claim, WindowDrafts } from "./windowDrafts";
import type { Draft, PromptStashEntry } from "./promptStash.logic";
type ThreadDraft = Draft & {
  stashed?: PromptStashEntry[];
  // Only the local composer restores the intended parallel recipients.
  fanOut?: import("@/components/ui/ModelPicker").FanOutTarget[];
  editing?: { id: string; revision?: number };
  previous?: {
    message: import("@/components/canvas/PromptExtras").Message;
    mode: "plan" | "execute";
  };
};
export class ThreadDrafts extends WindowDrafts<ThreadDraft> {
  constructor(acquire = (key: string) => claim("rover.message." + key)) {
    super(
      new LocalDrafts<ThreadDraft>(
        "messages",
        (v) =>
          typeof v.text === "string" &&
          Array.isArray(v.attachments) &&
          v.attachments.every(
            (a) =>
              a && typeof a.label === "string" && typeof a.type === "string",
          ) &&
          (!v.fanOut || Array.isArray(v.fanOut)) &&
          (!v.previous || typeof v.previous.message?.text === "string") &&
          ["plan", "execute"].includes(v.mode ?? ""),
      ),
      "window-chat-v1",
      (id) => "prism.rover.chat-window." + id,
      acquire,
    );
  }

  tryPersist(scope: string, value: ThreadDraft) {
    return this.tryReplace(scope, value);
  }
  // Another live window owns this slot. Offer its ordinary unsent text
  // once, without copying submissions, recipients of parallel runs, pending
  // edits, referenced documents, attachment grants or the original shelf.
  preview(scope: string) {
    const draft = this.competing(scope);
    if (
      !draft?.text ||
      draft.submission ||
      draft.editing ||
      draft.previous ||
      draft.attachments.length ||
      draft.fanOut ||
      draft.grillMe ||
      draft.mode !== "execute" ||
      /\[\[(?:ref|to):/.test(draft.text)
    )
      return;
    return {
      text: draft.text,
      doc: draft.doc,
      attachments: [],
      draftTarget: draft.draftTarget,
    };
  }

  otherWindows(scope: string) {
    return this.others(scope).flatMap((key) => {
      const draft = this.peek(scope, key);
      if (
        !draft ||
        (!draft.text &&
          !draft.attachments.length &&
          !draft.stashed?.length &&
          !draft.previous &&
          draft.mode === "execute")
      )
        return [];
      return [
        { key, label: promptTitle(draft), count: draft.stashed?.length ?? 0 },
      ];
    });
  }
  removeAll(scope: string) {
    this.purge(scope);
  }
}
export const threadDrafts = new ThreadDrafts();

export function persistComposer(key: string, value: ThreadDraft) {
  const stashed = threadDrafts.get(key)?.stashed;
  if (
    value.text ||
    value.attachments.length ||
    value.previous ||
    value.mode === "plan" ||
    stashed?.length
  ) {
    threadDrafts.set(key, { ...value, stashed });
  } else threadDrafts.delete(key);
}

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
