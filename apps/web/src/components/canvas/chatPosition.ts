// Bounded to this renderer. History contains geometric positions and opaque
// local event keys only. It is never serialized or attached to a prompt.
export interface ChatPosition {
  expanded: Set<string>;
  scrollTop: number;
  viewportHeight: number;
  turnKey?: string;
  eventId?: string;
  offset: number;
  tail?: string;
  unread: boolean;
  heights: Record<string, number>;
}

const history = new Map<string, ChatPosition>();

export function chatPosition(scope: string) {
  return history.get(scope);
}

export function saveChatPosition(
  scope: string,
  view: HTMLElement,
  following: boolean,
  expanded: Set<string>,
  heights: Record<string, number>,
  tail: string | undefined,
  unread: boolean,
) {
  if (!view.clientHeight || !view.querySelector("[data-turn-key]")) return;
  history.delete(scope);
  if (following && !expanded.size) return;
  const rect = view.getBoundingClientRect();
  const visible = (node: HTMLElement) => {
    const bounds = node.getBoundingClientRect();
    return (
      bounds.height > 0 &&
      bounds.bottom > rect.top + 1 &&
      bounds.top < rect.bottom
    );
  };
  const row = following
    ? undefined
    : Array.from(view.querySelectorAll<HTMLElement>("[data-turn-key]")).find(
        visible,
      );
  const event =
    row &&
    Array.from(row.querySelectorAll<HTMLElement>("[data-event-id]")).find(
      visible,
    );
  const position = {
    expanded: new Set([...expanded].slice(-512)),
    scrollTop: view.scrollTop,
    viewportHeight: view.clientHeight,
    turnKey: row?.dataset.turnKey,
    eventId: event?.dataset.eventId,
    offset:
      ((event || row)?.getBoundingClientRect().top ?? rect.top) - rect.top,
    tail,
    unread,
    heights: Object.fromEntries(Object.entries(heights).slice(-512)),
  };
  history.set(scope, position);
  if (history.size > 64) {
    const oldest = history.keys().next().value;
    if (oldest !== undefined) history.delete(oldest);
  }
}

export function returnToPosition(
  view: HTMLElement,
  saved: ChatPosition,
  turnKey: string,
) {
  const row = Array.from(
    view.querySelectorAll<HTMLElement>("[data-turn-key]"),
  ).find((node) => node.dataset.turnKey === turnKey);
  if (!row) return false;
  const element =
    saved.eventId &&
    Array.from(row.querySelectorAll<HTMLElement>("[data-event-id]")).find(
      (node) => node.dataset.eventId === saved.eventId,
    );
  view.scrollTop +=
    (element || row).getBoundingClientRect().top -
    view.getBoundingClientRect().top -
    saved.offset;
  return true;
}

// Store a bookmark only for the same immutable editor document. Any draft
// replacement (including a storage event) automatically invalidates it.
export const draftSelections = new WeakMap<
  object,
  { scope: string; from: number; to: number; focus: boolean }
>();
