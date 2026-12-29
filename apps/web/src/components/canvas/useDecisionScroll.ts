import { useLayoutEffect, useRef } from "react";

// Scroll only the options. The timeline, draft and keyboard focus must stay
// where the reader left them, even when a selection comes from a number key.
function reveal(list: HTMLElement, choice: HTMLElement) {
  const view = list.getBoundingClientRect();
  const row = choice.getBoundingClientRect();
  const gap = 6;
  if (row.top < view.top + gap || row.height > view.height - 2 * gap) {
    list.scrollTop += row.top - view.top - gap;
  } else if (row.bottom > view.bottom - gap) {
    list.scrollTop += row.bottom - view.bottom + gap;
  }
}

export function useDecisionScroll() {
  const ref = useRef<HTMLDivElement>(null);
  const active = useRef<HTMLElement | null>(null);

  function follow(option?: HTMLElement) {
    const list = ref.current;
    if (!list || !option) return;
    active.current = option;
    reveal(list, option);
  }

  useLayoutEffect(() => {
    const list = ref.current;
    if (!list) return;
    function updateEdges() {
      if (!list) return;
      list.toggleAttribute("data-before", list.scrollTop > 1);
      list.toggleAttribute(
        "data-after",
        list.scrollHeight - list.clientHeight - list.scrollTop > 1,
      );
    }
    function readerScrolled() {
      updateEdges();
      const row = active.current;
      if (!row || !list) return;
      const view = list.getBoundingClientRect();
      const r = row.getBoundingClientRect();
      if (r.top >= view.bottom || r.bottom <= view.top) active.current = null;
    }
    const resize = new ResizeObserver(() => {
      const row = active.current;
      if (row && row.getAttribute("aria-pressed") === "true") reveal(list, row);
      updateEdges();
    });
    resize.observe(list);
    for (const child of list.children) resize.observe(child);
    list.addEventListener("scroll", readerScrolled, { passive: true });
    updateEdges();
    return () => {
      resize.disconnect();
      list.removeEventListener("scroll", readerScrolled);
    };
  }, []);

  return { ref, follow };
}
