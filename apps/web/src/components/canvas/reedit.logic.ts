import type { ContextAttachment } from "@prism-rover/protocol";
type Part = { text: string; attachments: ContextAttachment[]; grillMe?: boolean };

// Never let a marker in one message acquire an attachment from the other.
// Renew the appended IDs even if two separate chats used the same counter.
export function appendPrompt(
  current: Part,
  incoming: Part,
  nextId: () => string,
): Part | undefined {
  const ids = new Set(current.attachments.map((a) => a.refId).filter(Boolean));
  const renamed = new Map<string, string>();
  const attachments = [...current.attachments];
  for (const a of incoming.attachments) {
    if (!a.refId) {
      attachments.push(a);
      continue;
    }
    if (renamed.has(a.refId)) return;
    const id = nextId();
    if (
      !/^[a-z0-9]+$/.test(id) ||
      ids.has(id) ||
      current.text.includes("[[ref:" + id + "]]") ||
      incoming.text.includes("[[ref:" + id + "]]")
    )
      return;
    ids.add(id);
    renamed.set(a.refId, id);
    attachments.push({ ...a, refId: id });
  }
  let conflict = false;
  const suffix = incoming.text.replace(/\[\[ref:([a-z0-9]+)\]\]/g, (raw, id) => {
    const mapped = renamed.get(id);
    if (mapped) return "[[ref:" + mapped + "]]";
    if (ids.has(id)) conflict = true;
    return raw;
  });
  if (conflict) return;
  return {
    text: [current.text, suffix].filter(Boolean).join("\n\n"),
    attachments,
    grillMe: current.grillMe || incoming.grillMe,
  };
}
