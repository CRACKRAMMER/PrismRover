// Share the daemon's top-level trailing-fence rule. While streaming the
// closing line may still be missing. Nested examples and inline code stay
// visible. Keep the common case free of line arrays or Markdown AST work.
const tags = [
  "prover-question",
  "prover-questions",
  "grill-me-questions",
  "questions",
];
const tick = "\u0060";
const fence = tick.repeat(3);
export function beforeQuestionBlock(text: string, streaming: boolean) {
  if (!text.includes(fence)) return text;
  const end = text.trimEnd().length;
  let open: { marker: string; length: number; offset?: number } | undefined;
  let line = 0;
  while (line < end) {
    const next = text.indexOf("\n", line);
    const to = next < 0 ? end : Math.min(next, end);
    const start = line;
    line = next < 0 ? end : next + 1;
    let pos = start;
    while (pos - start < 3 && text[pos] === " ") pos++;
    const marker = text[pos];
    if (marker !== tick && marker !== "~") continue;
    let stop = pos;
    while (stop < to && text[stop] === marker) stop++;
    const n = stop - pos;
    if (n < 3) continue;
    const info = text.slice(stop, to).trim();
    if (open) {
      if (open.marker === marker && n >= open.length && info === "") {
        if (open.offset !== undefined && to === end)
          return text.slice(0, open.offset);
        open = undefined;
      }
    } else if (marker !== tick || !info.includes(tick)) {
      const control =
        marker === tick &&
        n === 3 &&
        (tags.includes(info) ||
          (streaming && to === end && tags.some((t) => t.startsWith(info))));
      open = { marker, length: n, offset: control ? start : undefined };
    }
  }
  return open?.offset === undefined ? text : text.slice(0, open.offset);
}
