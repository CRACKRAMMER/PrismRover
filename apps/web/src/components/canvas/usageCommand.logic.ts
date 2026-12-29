type Draft = {
  text: string;
  attachments?: readonly { refId?: string }[];
  submission?: unknown;
  grillMe?: boolean;
};

/** Only real attachment chips can surround a standalone local command. */
export function usageCommand(
  draft: Draft,
  prefix: string,
  selected?: string,
): "consume" | "preserve" | undefined {
  const { text, attachments } = draft;
  let command = text;
  if (attachments?.length && text.includes("[[ref:")) {
    const attached = new Set(attachments.map((a) => a.refId));
    command = text.replace(/\[\[ref:([^\]\r\n]+)\]\]/g, (raw, ref: string) =>
      attached.has(ref) ? " " : raw,
    );
  }
  const trimmed = command.trim();
  const prefixed = trimmed.startsWith("/") || (prefix.length === 1 && trimmed.startsWith(prefix));
  const name = trimmed.slice(1).toLowerCase();
  const standalone = prefixed && (name === "cost" || name === "usage");
  // A click on a completion (including an abbreviated one) explicitly opens
  // settings. A normal send must never consume a sentence mentioning /usage.
  if (selected === undefined && !standalone) return undefined;
  if (attachments?.length || draft.submission || draft.grillMe) return "preserve";
  // A menu opened from the toolbar can receive an arbitrary editor selection.
  // Only a genuine, standalone prefix may be consumed as a completion.
  const completion =
    prefixed && selected === trimmed && ("cost".startsWith(name) || "usage".startsWith(name));
  return standalone || completion ? "consume" : "preserve";
}
