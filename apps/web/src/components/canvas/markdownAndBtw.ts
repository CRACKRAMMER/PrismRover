/**
 * Pure Markdown & `/btw` parsing helpers (zero DOM/window dependencies).
 */

/**
 * Safely splits ATX Markdown headings glued onto sentence-ending punctuation
 * (e.g. from legacy multi-turn concatenation like `测试覆盖。## 项目概览`)
 * while leaving fenced code blocks and inline code spans untouched.
 */
export function normalizeGluedMarkdownHeadings(src: string): string {
  if (!src || !src.includes("#")) return src;
  const lines = src.split("\n");
  let fenceChar: string | null = null;
  let fenceLen = 0;

  const normalizeProse = (segment: string) =>
    segment.replace(
      /([。！？；：.!?:])([ \t]*)(#{1,6}[ \t]+(?=\S))/g,
      "$1\n\n$3",
    );

  const normalizeLine = (line: string) => {
    if (!line.includes("#")) return line;
    const parts = line.split(/(`+[^`]*`+)/g);
    for (let i = 0; i < parts.length; i += 2) {
      parts[i] = normalizeProse(parts[i]);
    }
    return parts.join("");
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = line.match(/^[ \t]{0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!fenceChar) {
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    if (!fenceChar) {
      lines[i] = normalizeLine(line);
    }
  }
  return lines.join("\n");
}

/**
 * Parses `/btw <question>` or `<workbenchPrefix>btw <question>`.
 * Returns `null` when input is not a `/btw` command.
 */
export function parseBtwCommand(
  raw: string,
  workbenchPrefix = "!",
): { matched: true; question: string } | null {
  const trimmed = raw.trim();
  const escaped = workbenchPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^(?:/|${escaped})btw(?:\\s+([\\s\\S]*))?$`, "i");
  const m = trimmed.match(re);
  if (!m) return null;
  return { matched: true, question: (m[1] ?? "").trim() };
}
