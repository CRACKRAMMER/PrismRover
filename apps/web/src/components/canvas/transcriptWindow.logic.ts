export const VIRTUALIZE_TURN_THRESHOLD = 24;
export const ALWAYS_KEEP_TAIL_TURNS = 8;

export interface TurnEventLike {
  id: string;
  turn: number;
}

export interface TurnGroup<E extends TurnEventLike = TurnEventLike> {
  turnKey: string;
  turn: number;
  events: E[];
  eventIds: string[];
}

export type TurnWindowSegment =
  | { type: "spacer"; key: string; heightPx: number }
  | { type: "turn"; index: number; turnKey: string };

export interface VisibleTurnWindow {
  virtualized: boolean;
  visibleIndices: number[];
  topSpacerPx: number;
  bottomSpacerPx: number;
  totalHeightPx: number;
  segments: TurnWindowSegment[];
}

/**
 * Groups events by turn number in chronological order of first appearance.
 * Guarantees each distinct contiguous turn block gets a stable `turnKey`.
 */
export function groupEventsByTurn<E extends TurnEventLike>(events: readonly E[]): TurnGroup<E>[] {
  const groups: TurnGroup<E>[] = [];
  const byTurn = new Set<number>();
  for (const ev of events) {
    const turnNum = typeof ev.turn === "number" && Number.isFinite(ev.turn) ? ev.turn : 0;
    let group = groups.at(-1);
    if (!group || group.turn !== turnNum) {
      group = {
        turnKey: "turn-" + turnNum + (byTurn.has(turnNum) ? "-part-" + ev.id : ""),
        turn: turnNum,
        events: [],
        eventIds: [],
      };
      byTurn.add(turnNum);
      groups.push(group);
    }
    group.events.push(ev);
    group.eventIds.push(ev.id);
  }
  return groups;
}

export function computeVisibleTurnWindow(params: {
  turnKeys: readonly string[];
  heights: Readonly<Record<string, number>>;
  defaultHeight: number;
  scrollTop: number;
  viewportHeight: number;
  overscanPx: number;
  alwaysKeepTail?: number;
  forceIncludeKeys?: ReadonlySet<string>;
  /**
   * When true (initial mount / actively following live tail), anchor the
   * visible window directly at the bottom of the transcript instead of
   * mounting turn 0..k and bouncing on first paint.
   */
  pinnedToBottom?: boolean;
}): VisibleTurnWindow {
  const {
    turnKeys,
    heights,
    defaultHeight,
    scrollTop,
    viewportHeight,
    overscanPx,
    alwaysKeepTail = ALWAYS_KEEP_TAIL_TURNS,
    forceIncludeKeys,
    pinnedToBottom = false,
  } = params;

  const count = turnKeys.length;
  const est = Math.max(40, defaultHeight);
  const itemHeights = turnKeys.map((k) => {
    const h = heights[k];
    return typeof h === "number" && Number.isFinite(h) && h > 0 ? h : est;
  });
  const totalHeightPx = itemHeights.reduce((sum, h) => sum + h, 0);

  if (count <= VIRTUALIZE_TURN_THRESHOLD) {
    const visibleIndices = turnKeys.map((_, idx) => idx);
    return {
      virtualized: false,
      visibleIndices,
      topSpacerPx: 0,
      bottomSpacerPx: 0,
      totalHeightPx,
      segments: turnKeys.map((turnKey, index) => ({ type: "turn", index, turnKey })),
    };
  }

  const safeViewport = Math.max(viewportHeight, 400);
  const effectiveScrollTop = pinnedToBottom
    ? Math.max(0, totalHeightPx - safeViewport)
    : Math.max(0, scrollTop);
  const rangeStart = Math.max(0, effectiveScrollTop - overscanPx);
  const rangeEnd = effectiveScrollTop + safeViewport + overscanPx;
  const tailStart = Math.max(0, count - Math.max(1, alwaysKeepTail));

  const visibleMask = new Array<boolean>(count).fill(false);
  let cursorY = 0;
  for (let i = 0; i < count; i += 1) {
    const h = itemHeights[i];
    const itemTop = cursorY;
    const itemBottom = cursorY + h;
    cursorY = itemBottom;

    const inViewport = itemBottom >= rangeStart && itemTop <= rangeEnd;
    const inTail = i >= tailStart;
    const forced = !!forceIncludeKeys?.has(turnKeys[i]);
    if (inViewport || inTail || forced) {
      visibleMask[i] = true;
    }
  }

  const visibleIndices: number[] = [];
  const segments: TurnWindowSegment[] = [];
  let spacerAcc = 0;
  let spacerStart = 0;
  let topSpacerPx = 0;
  let seenFirstVisible = false;
  let lastVisibleIdx = -1;

  for (let i = 0; i < count; i += 1) {
    if (visibleMask[i]) {
      if (spacerAcc > 0) {
        segments.push({
          type: "spacer",
          key: `sp-${spacerStart}-${i - 1}`,
          heightPx: spacerAcc,
        });
        if (!seenFirstVisible) topSpacerPx = spacerAcc;
        spacerAcc = 0;
      }
      seenFirstVisible = true;
      lastVisibleIdx = i;
      visibleIndices.push(i);
      segments.push({ type: "turn", index: i, turnKey: turnKeys[i] });
    } else {
      if (spacerAcc === 0) spacerStart = i;
      spacerAcc += itemHeights[i];
    }
  }

  let bottomSpacerPx = 0;
  if (spacerAcc > 0) {
    segments.push({
      type: "spacer",
      key: `sp-${spacerStart}-${count - 1}`,
      heightPx: spacerAcc,
    });
    if (lastVisibleIdx < count - 1) bottomSpacerPx = spacerAcc;
  }

  return {
    virtualized: true,
    visibleIndices,
    topSpacerPx,
    bottomSpacerPx,
    totalHeightPx,
    segments,
  };
}
