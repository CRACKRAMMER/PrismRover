export type Widths = {
  tools?: number;
  editor?: number;
  locked?: number;
};

/** The stored values are intent. Never persist a viewport-induced clamp. */
export function panelWidth(width: number, wide: boolean, sizes: Widths) {
  const regular = sizes.tools ?? width / 2;
  // Leave room for the conversation. Entering a wide editor must not shrink
  // a manually enlarged normal panel, or change the normal preference.
  const editor =
    sizes.editor ?? Math.max(regular, Math.min(0.62 * width, width - 408));
  const requested = sizes.locked ?? (wide ? editor : regular);
  const actual = Math.max(
    0,
    Math.min(width - 320, Math.max(Math.min(320, width * 0.45), requested)),
  );
  return {
    actual: Math.round(actual),
    key: sizes.locked !== undefined ? "locked" : wide ? "editor" : "tools",
  } as const;
}
