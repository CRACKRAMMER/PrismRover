/**
 * Pure, zero-DOM Markdown block splitter for streaming replies.
 *
 * Splits streaming Markdown at top-level blank-line boundaries while keeping
 * open fenced code blocks (``` or ~~~) intact so completed paragraphs, tables,
 * lists, and code blocks remain immutable in `stableBlocks` and only
 * `activeTail` re-parses as tokens arrive.
 */

export interface SplitStreamingMarkdownResult {
  stableBlocks: string[];
  activeTail: string;
}

const TOP_LEVEL_FENCE_RE = /^[ ]{0,3}(?:>[ ]?)*(`{3,}|~{3,})(.*)$/;
const INDENTED_LIST_FENCE_RE = /^[ \t]{0,8}(`{3,}|~{3,})(.*)$/;
const LIST_ITEM_START_RE = /^[ ]{0,3}(?:[-+*]|\d+[.)])[ \t]+/;
const BLANK_LINE_RE = /^[ \t]*$/;

function matchFenceOpener(
  line: string,
  inListBlock: boolean,
): { char: string; len: number } | null {
  const m = (inListBlock ? INDENTED_LIST_FENCE_RE : TOP_LEVEL_FENCE_RE).exec(line);
  if (!m) return null;
  const marker = m[1];
  const info = m[2] ?? "";
  // CommonMark: backtick fence info strings cannot contain backticks (prevents
  // treating inline spans like ```code``` as an opening code fence).
  if (marker[0] === "`" && info.includes("`")) return null;
  return { char: marker[0], len: marker.length };
}

function isFenceCloser(
  line: string,
  fenceChar: string,
  fenceLen: number,
  inListBlock: boolean,
): boolean {
  const m = (inListBlock ? INDENTED_LIST_FENCE_RE : TOP_LEVEL_FENCE_RE).exec(line);
  if (!m) return false;
  const marker = m[1];
  const trailing = m[2] ?? "";
  return (
    marker[0] === fenceChar &&
    marker.length >= fenceLen &&
    BLANK_LINE_RE.test(trailing)
  );
}

export function splitStreamingMarkdown(raw: string): SplitStreamingMarkdownResult {
  if (!raw) {
    return { stableBlocks: [], activeTail: "" };
  }

  const normalized = raw.includes("\r") ? raw.replace(/\r\n?/g, "\n") : raw;
  const lines = normalized.split("\n");
  const lastIdx = lines.length - 1;

  const stableBlocks: string[] = [];
  let currentLines: string[] = [];
  let hasContent = false;
  let inListBlock = false;
  let openFenceChar: string | null = null;
  let openFenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (openFenceChar !== null) {
      currentLines.push(line);
      if (isFenceCloser(line, openFenceChar, openFenceLen, inListBlock)) {
        openFenceChar = null;
        openFenceLen = 0;
      }
      continue;
    }

    const isBlank = BLANK_LINE_RE.test(line);
    // A blank line only acts as a top-level block separator when it is a
    // completed line (i < lastIdx), NOT the trailing empty string produced by
    // a single newline at the end of `raw` (e.g. `"| a | b |\n"`).
    if (isBlank && i < lastIdx) {
      if (hasContent) {
        stableBlocks.push(currentLines.join("\n"));
        currentLines = [];
        hasContent = false;
        inListBlock = false;
      }
      continue;
    }

    if (isBlank) {
      // Trailing whitespace/empty line after a single newline at EOF.
      if (hasContent) {
        currentLines.push(line);
      }
      continue;
    }

    if (!hasContent && LIST_ITEM_START_RE.test(line)) {
      inListBlock = true;
    }

    const opener = matchFenceOpener(line, inListBlock);
    if (opener) {
      openFenceChar = opener.char;
      openFenceLen = opener.len;
    }

    currentLines.push(line);
    hasContent = true;
  }

  return {
    stableBlocks,
    activeTail: hasContent ? currentLines.join("\n") : "",
  };
}
