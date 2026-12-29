// The layout is local to the renderer. A tab's position is never its identity.
export function reconcileRailOrder(
  previous: readonly string[],
  available: readonly string[],
) {
  const missing = new Set(available);
  const keep = previous.filter((id) => missing.delete(id));
  return [...keep, ...missing];
}

export function moveRailTab(order: readonly string[], id: string, to: string) {
  const from = order.indexOf(id);
  const index = order.indexOf(to);
  if (from < 0 || index < 0 || from === index) return order;
  const next = order.slice();
  next.splice(from, 1);
  next.splice(index, 0, id);
  return next;
}

export function nearestRailTab(order: readonly string[], id: string) {
  const index = order.indexOf(id);
  return index < 0 ? undefined : (order[index + 1] ?? order[index - 1]);
}
