import { memo, useEffect, useRef, useState, type RefObject } from "react";
import type { MinimapTick } from "./timelineNavigation";

interface Props {
  ticks: MinimapTick[];
  viewportRef: RefObject<HTMLDivElement | null>;
  onJump: (eventId: string) => void;
}

const TICK_COLORS: Record<MinimapTick["kind"], string> = {
  user: "bg-[var(--accent-sky)]",
  tool: "bg-[var(--text-muted)]/60",
  assistant: "bg-[var(--text-secondary)]/70",
  approval: "bg-[var(--accent-amber)]",
  error: "bg-[var(--accent-rose)]",
};

/**
 * T3-Code-inspired isolated-render timeline minimap.
 * Updates the currently visible tick imperatively via DOM attributes so
 * scrolling and streaming deltas cause ZERO React re-renders of the timeline.
 */
export const TimelineMinimap = memo(function TimelineMinimap({
  ticks,
  viewportRef,
  onJump,
}: Props) {
  const railRef = useRef<HTMLDivElement>(null);
  const [hovered, setHovered] = useState<{ tick: MinimapTick; topPx: number } | null>(null);

  useEffect(() => {
    const view = viewportRef.current;
    const rail = railRef.current;
    if (!view || !rail || ticks.length < 3) return;

    let raf = 0;
    const syncActive = () => {
      raf = 0;
      const nodes = view.querySelectorAll<HTMLElement>("[data-event-id]");
      if (!nodes.length) return;
      const viewRect = view.getBoundingClientRect();
      const targetY = viewRect.top + viewRect.height * 0.28;
      let closestId = "";
      let bestDist = Infinity;
      nodes.forEach((el) => {
        const r = el.getBoundingClientRect();
        const dist = Math.abs(r.top - targetY);
        if (dist < bestDist) {
          bestDist = dist;
          closestId = el.dataset.eventId ?? "";
        }
      });
      rail.querySelectorAll<HTMLElement>("[data-mm-id]").forEach((btn) => {
        if (btn.dataset.mmId === closestId) {
          btn.dataset.active = "true";
        } else {
          delete btn.dataset.active;
        }
      });
    };

    const onScroll = () => {
      if (!raf) raf = window.requestAnimationFrame(syncActive);
    };
    syncActive();
    view.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      view.removeEventListener("scroll", onScroll);
      if (raf) window.cancelAnimationFrame(raf);
    };
  }, [ticks, viewportRef]);

  if (ticks.length < 3) return null;

  return (
    <aside
      ref={railRef}
      aria-label="Timeline minimap"
      className="pointer-events-auto absolute top-4 right-1.5 bottom-4 z-10 hidden w-4 flex-col items-center justify-center gap-1 select-none sm:flex"
      onMouseLeave={() => setHovered(null)}
    >
      <div className="flex max-h-full w-full flex-col items-center gap-[3px] overflow-hidden py-1">
        {ticks.map((tick) => {
          const widthCls =
            tick.kind === "user"
              ? "w-3"
              : tick.kind === "error" || tick.kind === "approval"
                ? "w-3"
                : tick.kind === "assistant"
                  ? "w-2.5"
                  : "w-1.5";
          return (
            <button
              key={tick.id}
              type="button"
              data-mm-id={tick.eventId}
              aria-label={`Turn ${tick.turn}: ${tick.summary}`}
              onMouseEnter={(e) => {
                const parentRect = railRef.current?.getBoundingClientRect();
                const btnRect = e.currentTarget.getBoundingClientRect();
                setHovered({
                  tick,
                  topPx: parentRect ? btnRect.top - parentRect.top : 0,
                });
              }}
              onClick={() => onJump(tick.eventId)}
              className="group flex h-2 w-4 items-center justify-end pr-0.5 focus:outline-none data-[active=true]:scale-x-125"
            >
              <span
                className={`block h-[2.5px] rounded-full transition-all group-hover:h-[4px] group-hover:w-3.5 ${widthCls} ${TICK_COLORS[tick.kind]}`}
              />
            </button>
          );
        })}
      </div>

      {hovered && (
        <div
          style={{ top: Math.max(0, hovered.topPx - 14) }}
          className="pointer-events-none absolute right-6 z-20 w-56 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[11px] shadow-md"
        >
          <div className="flex items-center justify-between gap-1 text-[10px] font-medium text-[var(--text-muted)]">
            <span className="uppercase">{hovered.tick.kind}</span>
            <span className="font-mono-num">Turn {hovered.tick.turn}</span>
          </div>
          <p className="mt-0.5 line-clamp-2 text-[var(--text-primary)]">
            {hovered.tick.summary}
          </p>
        </div>
      )}
    </aside>
  );
});
