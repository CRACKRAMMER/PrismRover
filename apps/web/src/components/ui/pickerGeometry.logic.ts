export type PointerSample = { x: number; y: number; time: number };
type Bounds = { left: number; right: number; top: number; bottom: number };

// Give a diagonal trip to the next column a short grace period. The pointer
// must get closer to the child, and the projected path must intersect it.
// This works for fly-outs on either side and does not delay vertical browsing.
export function enteringColumn(from: PointerSample | undefined, to: PointerSample, child: Bounds) {
  if (!from || to.time - from.time > 320 || to.time < from.time || from.x === to.x) return false;
  const edge = from.x < child.left ? child.left : from.x > child.right ? child.right : undefined;
  if (edge === undefined) return false;
  const remaining = (edge - from.x) / (to.x - from.x);
  if (remaining < 1) return false;
  const projected = from.y + (to.y - from.y) * remaining;
  return projected >= child.top - 12 && projected <= child.bottom + 12;
}

// Keep the same outer edge while opening submenus. Bounds are CSS pixels in
// visual-viewport coordinates, including keyboard and pinch-zoom offsets.
export function pickerPlacement(frame: Bounds, viewport: Bounds, width: number, stack: boolean) {
  const available = viewport.right - viewport.left;
  const expanded = available >= 820 ? 688 : 508;
  const reverse = !stack && available >= 640 && frame.left + expanded > viewport.right - 8;
  const end = Math.max(frame.right, viewport.left + expanded + 8);
  const start = reverse ? end - width : stack ? frame.right - width : frame.left;
  return {
    reverse,
    left: Math.max(viewport.left + 8, Math.min(start, viewport.right - width - 8)),
  };
}
