export interface ViewportSize {
  width: number;
  height: number;
}

export interface BrowserCursorPoint {
  x: number;
  y: number;
}

export interface BrowserKeyEventLike {
  key: string;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  metaKey?: boolean;
  isComposing?: boolean;
}

const DEFAULT_VIEWPORT: ViewportSize = { width: 960, height: 720 };
const MIN_WIDTH = 360;
const MAX_WIDTH = 1920;
const MIN_HEIGHT = 320;
const MAX_HEIGHT = 1400;

const SPECIAL_FORWARD_KEYS = new Set([
  "Enter",
  "Backspace",
  "Tab",
  "Escape",
  "Delete",
  "Insert",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  "F1",
  "F2",
  "F3",
  "F4",
  "F5",
  "F6",
  "F7",
  "F8",
  "F9",
  "F10",
  "F11",
  "F12",
]);

const MODIFIER_ONLY_KEYS = new Set([
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "CapsLock",
  "NumLock",
  "ScrollLock",
  "Process",
  "Dead",
  "Unidentified",
]);

const WORKBENCH_SHORTCUT_KEYS = new Set(["k", "b", "j", "`", ","]);

/**
 * Clamps display devicePixelRatio into a crisp, bandwidth-safe `[1, 2]` range.
 */
export function computeBrowserDpr(rawDpr?: number): number {
  if (!Number.isFinite(rawDpr) || (rawDpr ?? 0) < 1) {
    return 1;
  }
  const clamped = Math.max(1, Math.min(2, rawDpr as number));
  return Math.round(clamped * 100) / 100;
}

/**
 * Computes a Chromium CDP viewport matching the visible right-pane container.
 * Uses the actual measured box dimensions so narrow/tall split panes render
 * full-bleed instead of a letterboxed 1280x800 horizontal strip.
 */
export function computeBrowserViewport(
  rect: { width: number; height: number } | null | undefined,
  zoom = 1,
): ViewportSize {
  if (!rect || !Number.isFinite(rect.width) || !Number.isFinite(rect.height)) {
    return DEFAULT_VIEWPORT;
  }
  const rawW = Math.round(rect.width);
  const rawH = Math.round(rect.height);
  if (rawW < 40 || rawH < 40) {
    return DEFAULT_VIEWPORT;
  }
  return {
    width: Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.round(rawW / zoom))),
    height: Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, Math.round(rawH / zoom))),
  };
}

/**
 * Avoids redundant `set_viewport` RPCs for sub-pixel or tiny layout jitters,
 * while triggering a sync when the split pane or display DPR meaningfully changes.
 */
export function shouldResizeBrowserViewport(
  prev: ViewportSize | null,
  next: ViewportSize,
  thresholdPx = 24,
  prevDpr?: number,
  nextDpr?: number,
): boolean {
  if (!prev) return true;
  if (
    prevDpr !== undefined &&
    nextDpr !== undefined &&
    Math.abs(prevDpr - nextDpr) >= 0.05
  ) {
    return true;
  }
  return (
    Math.abs(prev.width - next.width) >= thresholdPx ||
    Math.abs(prev.height - next.height) >= thresholdPx
  );
}

/**
 * Builds a CDP key combo string for special navigation/editing keys and modifier
 * shortcuts, returning `null` for plain text input (handled via IME/onInput -> insert_text),
 * paste shortcuts (handled via onPaste), or global workbench shortcuts.
 */
export function buildBrowserKeyCombo(e: BrowserKeyEventLike): string | null {
  if (e.isComposing) return null;
  const key = e.key;
  if (!key || MODIFIER_ONLY_KEYS.has(key)) return null;

  const lower = key.toLowerCase();
  const hasPrimaryMod = !!e.ctrlKey || !!e.metaKey;

  // Preserve PrismRover global workbench shortcuts.
  if (hasPrimaryMod && !e.altKey && !e.shiftKey && WORKBENCH_SHORTCUT_KEYS.has(lower)) {
    return null;
  }
  // Let native `onPaste` deliver clipboard text via `insert_text` cleanly across OSes.
  if (hasPrimaryMod && !e.altKey && !e.shiftKey && lower === "v") {
    return null;
  }

  const isSpecial = SPECIAL_FORWARD_KEYS.has(key);
  const hasNonShiftMod = !!e.ctrlKey || !!e.altKey || !!e.metaKey;

  // Plain printable characters (including space, `+`, Shift-symbols, and IME text)
  // are captured through the hidden `<textarea>` `onInput`/`onCompositionEnd` -> `insert_text`.
  if (!isSpecial && !hasNonShiftMod) {
    return null;
  }

  const mods: string[] = [];
  if (e.ctrlKey) mods.push("Ctrl");
  if (e.altKey) mods.push("Alt");
  if (e.metaKey) mods.push("Meta");
  if (e.shiftKey && (isSpecial || hasNonShiftMod)) mods.push("Shift");

  const normalizedKey = key === " " ? "Space" : key;
  return mods.length ? `${mods.join("+")}+${normalizedKey}` : normalizedKey;
}

/**
 * Maps mouse event button number (`0 | 1 | 2`) to engine button name.
 */
export function mapMouseButton(button: number): "left" | "middle" | "right" {
  if (button === 2) return "right";
  if (button === 1) return "middle";
  return "left";
}

/**
 * Normalizes engine virtual cursor coordinates into `[0, 100]` percentages.
 * Supports both `[0, 1]` normalized coordinates and raw viewport pixels.
 */
export function normalizeBrowserCursor(
  cursor: BrowserCursorPoint | null | undefined,
  viewport: ViewportSize | null | undefined,
): { leftPct: number; topPct: number } | null {
  if (!cursor || !Number.isFinite(cursor.x) || !Number.isFinite(cursor.y)) {
    return null;
  }
  if (cursor.x >= 0 && cursor.x <= 1 && cursor.y >= 0 && cursor.y <= 1) {
    return {
      leftPct: cursor.x * 100,
      topPct: cursor.y * 100,
    };
  }
  const vw = viewport && viewport.width > 0 ? viewport.width : DEFAULT_VIEWPORT.width;
  const vh = viewport && viewport.height > 0 ? viewport.height : DEFAULT_VIEWPORT.height;
  const clamp = (v: number) => Math.max(0, Math.min(100, v));
  return {
    leftPct: clamp((cursor.x / vw) * 100),
    topPct: clamp((cursor.y / vh) * 100),
  };
}
