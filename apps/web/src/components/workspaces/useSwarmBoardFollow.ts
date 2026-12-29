import { useCallback, useLayoutEffect, useRef, useState } from "react";

/** Follow the bottom of this pane only. A reader looking back owns their position. */
export function useSwarmBoardFollow(
  id: string | undefined,
  latest: number | undefined,
  pane: string,
) {
  const feed = useRef<HTMLDivElement>(null);
  const previous = useRef(id);
  const pinned = useRef(true);
  const [behind, setBehind] = useState(false);
  const follow = useCallback(() => {
    const el = feed.current;
    if (!el) return;
    pinned.current = true;
    setBehind(false);
    el.scrollTop = el.scrollHeight;
  }, []);
  const onScroll = useCallback(() => {
    const el = feed.current;
    if (!el?.clientHeight) return;
    pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
    if (pinned.current) setBehind(false);
  }, []);

  useLayoutEffect(() => {
    if (previous.current !== id) {
      pinned.current = true;
      previous.current = id;
      setBehind(false);
    }
    if (!id || latest == null) return;
    if (pinned.current) follow();
    else setBehind(true);
  }, [id, latest, follow]);

  // A hidden mobile section can have zero height when messages arrive.
  useLayoutEffect(() => {
    const el = feed.current;
    if (!el) return;
    const sync = () => {
      if (pinned.current && el.clientHeight) follow();
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    return () => observer.disconnect();
  }, [id, pane, follow]);

  return { feed, follow, behind, onScroll };
}
