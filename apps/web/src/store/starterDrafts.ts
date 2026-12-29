import type { Message } from "@/components/canvas/PromptExtras";
import type { Selection } from "@/components/ui/ModelPicker";
import { LocalDrafts, preferred, preferenceKey } from "./persistent";
import { WindowDrafts, claim } from "./windowDrafts";

export type StarterDraft = Partial<Message> & {
  text: string;
  plan: boolean;
  roleId?: string;
  agent?: string;
  selection?: Selection;
};
export const starterKey = (host: string | null, id?: string) =>
  JSON.stringify([host, id]);

// The scratchpad is scoped to this window and host. It has no worktree,
// model, command expansion, submission identity, or attachment permissions.
const scratch = new Map<string, string>();
export function scratchText(host: string) {
  if (scratch.has(host)) return scratch.get(host) ?? "";
  try {
    return sessionStorage.getItem("prism.rover.unassigned." + host) ?? "";
  } catch {
    return "";
  }
}
export function keepScratch(host: string, text: string) {
  scratch.set(host, text);
  try {
    if (text) sessionStorage.setItem("prism.rover.unassigned." + host, text);
    else sessionStorage.removeItem("prism.rover.unassigned." + host);
  } catch {
    /* Editable in memory even in a private WebView. */
  }
}
const occupied = (d: StarterDraft) =>
  !!(
    d.text ||
    d.plan ||
    d.submission ||
    d.attachments?.length ||
    d.grillMe ||
    d.roleId
  );
export class StarterDrafts extends WindowDrafts<StarterDraft> {
  constructor(acquire = (key: string) => claim("rover.workspace." + key)) {
    super(
      new LocalDrafts<StarterDraft>(
        "workspace",
        (v) =>
          typeof v.text === "string" &&
          typeof v.plan === "boolean" &&
          (!v.attachments || Array.isArray(v.attachments)),
      ),
      "window-starter-v1",
      (id) => "prism.rover.starter-window." + id,
      acquire,
    );
  }
  otherWindows(scope: string) {
    return this.others(scope).flatMap((key) => {
      const draft = this.peek(scope, key);
      if (!draft || !occupied(draft)) return [];
      return [
        {
          key,
          label: draft.text.replace(/\s+/g, " ").trim().slice(0, 64),
          count: 0,
        },
      ];
    });
  }
  async assign(
    host: string,
    worktree: string,
    repo: string,
    text: string,
    stillHere: () => boolean,
  ) {
    const key = starterKey(host, worktree);
    const release = this.retain(key);
    try {
      await this.open(key);
      if (!stillHere() || !text.trim() || scratchText(host) !== text)
        return "stale";
      const current = this.get(key);
      if (current && occupied(current)) return "occupied";
      // Never copy tool or full-access settings from another context.
      const draft = {
        text,
        plan: false,
        ...preferred.get(preferenceKey(host, repo)),
      };
      if (!this.tryReplace(key, draft)) return "failed";
      keepScratch(host, "");
      return "ok";
    } catch {
      return "failed";
    } finally {
      release();
    }
  }
}
export const starterDrafts = new StarterDrafts();
