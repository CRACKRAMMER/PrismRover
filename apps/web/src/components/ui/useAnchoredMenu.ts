import { useRef, useLayoutEffect, useEffectEvent } from "react";
import {pickerPlacement} from "./pickerGeometry.logic";

export function useAnchoredMenu(
  menu: { anchor: HTMLElement; page: string; target?: string; hover?:boolean } | null,
  dismissAction: () => void,
  backAction?: () => void,
  loading = false,
) {
  const popup = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef<HTMLElement | null>(null);
  const dismissMenu = useEffectEvent(dismissAction);
  const backMenu = useEffectEvent(() => backAction?.());
  useLayoutEffect(() => {
    const el = popup.current;
    if (!menu || !el) return;
    const { anchor } = menu;
    const place = () => {
      const rect = anchor.getBoundingClientRect();
      const viewport = window.visualViewport;
      const top = viewport?.offsetTop ?? 0;
      const left = viewport?.offsetLeft ?? 0;
      const w = viewport?.width ?? innerWidth;
      const h = viewport?.height ?? innerHeight;
      const picker=el.classList.contains("runtime-picker");
      const stack=picker&&(w<640||el.hasAttribute("data-touch"));
      const box=picker?anchor.closest(".prompt-box")?.getBoundingClientRect():undefined;
      // A normal-size composer stays in full view. If the keyboard takes
      // most of the screen, anchor to the button instead of hiding the menu.
      const surface=box&&Math.max(box.top-top,top+h-box.bottom)>=192?box:rect;
      const above=surface.top-top,below=top+h-surface.bottom;
      el.style.maxWidth=Math.max(w-16,0)+"px";
      el.style.maxHeight=Math.max(0,Math.min(h-16,picker&&!stack?394:h,Math.max(100,Math.max(above,below)-16)))+"px";
      el.toggleAttribute("data-stacked",stack);
      const side=picker?pickerPlacement({left:rect.left,right:box?.right??rect.right,top:surface.top,bottom:surface.bottom},
        {left,top,right:left+w,bottom:top+h},el.offsetWidth,stack):undefined;
      el.toggleAttribute("data-reverse",!!side?.reverse);
      el.toggleAttribute("data-above",above>=below);
      if(picker&&!stack&&menu.page==="agent") {
        // Opening a column above the button must not move agents under the mouse.
        el.style.setProperty("--picker-height",Math.max(266,el.offsetHeight)+"px");
      }
      const preferredLeft=el.dataset.align==="end"?rect.right-el.offsetWidth:rect.left;
      el.style.left=(side?.left??Math.max(left+8,Math.min(preferredLeft,left+w-el.offsetWidth-8)))+"px";
      el.style.top=Math.max(top+8,Math.min(top+h-el.offsetHeight-8,
        above>=below?surface.top-el.offsetHeight-8:surface.bottom+8))+"px";
    };
    const dismiss = (event: Event) => {
      if (
        !el.contains(event.target as Node) &&
        !anchor.contains(event.target as Node)
      )
        dismissMenu();
    };
    const back = (event: Event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (menu.target) backMenu?.();
      else {
        dismissMenu();
        anchor.focus({ preventScroll: true });
      }
    };
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.metaKey || event.ctrlKey || event.altKey) return;
      // Editors with their own cancel affordance get the first Escape.
      if (event.key === "Escape" && event.target instanceof HTMLInputElement &&
          event.target.hasAttribute("data-menu-escape")) return;
      const editing =
        event.target instanceof HTMLInputElement ||
        event.target instanceof HTMLSelectElement;
      if (
        event.key === "Escape" ||
        (!editing && menu.target && event.key === "ArrowLeft")
      ) {
        back(event);
        return;
      }
      if (event.target instanceof HTMLSelectElement) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        event.stopPropagation();
        const rows = [
          ...(
            document.activeElement?.closest("fieldset") ?? el
          ).querySelectorAll<HTMLElement>(".model-row:enabled"),
        ].filter((row) => row.getClientRects().length > 0);
        const i = rows.indexOf(document.activeElement as HTMLElement);
        rows[
          i < 0
            ? event.key === "ArrowUp"
              ? rows.length - 1
              : 0
            : (i + (event.key === "ArrowUp" ? -1 : 1) + rows.length) %
              rows.length
        ]?.focus();
      } else if (
        event.key === "ArrowRight" &&
        !editing &&
        event.target instanceof HTMLButtonElement &&
        event.target.matches(".runtime-agents .model-row[data-provider], .runtime-detail .model-row[data-submenu]")
      ) {
        event.preventDefault();
        event.target.click();
      }
    };
    const resize = new ResizeObserver(place);
    resize.observe(el);
    resize.observe(anchor);
    const box=anchor.closest(".prompt-box");
    if(box&&el.classList.contains("runtime-picker"))resize.observe(box);
    place();
    const group =
      el.querySelector(".runtime-effort") ??
      el.querySelector(".runtime-detail") ??
      el;
    const focus =
      group.querySelector<HTMLElement>('.model-row:enabled[aria-pressed="true"]') ??
      group.querySelector<HTMLElement>(".model-row:enabled");
    if (!menu.hover) {
      pendingFocus.current = focus ?? el;
      (focus ?? el).focus({ preventScroll: true });
      // A focused row below the fold made Enter act on an invisible item.
      focus?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
    document.addEventListener("pointerdown", dismiss, true);
    document.addEventListener("focusin", dismiss, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("prismrover-back", back, true);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    window.visualViewport?.addEventListener("resize", place);
    window.visualViewport?.addEventListener("scroll", place);
    return () => {
      pendingFocus.current = null;
      resize.disconnect();
      document.removeEventListener("pointerdown", dismiss, true);
      document.removeEventListener("focusin", dismiss, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("prismrover-back", back, true);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
      window.visualViewport?.removeEventListener("resize", place);
      window.visualViewport?.removeEventListener("scroll", place);
    };
  }, [menu]);
  // The applied row can arrive after the first frame of a remote list.
  // Only continue the original focus action if the user hasn't navigated.
  useLayoutEffect(() => {
    const pending = pendingFocus.current;
    if (loading || !pending) return;
    pendingFocus.current = null;
    if (document.activeElement !== pending || menu?.page !== "model") return;
    const row = popup.current?.querySelector<HTMLElement>(
      '.runtime-detail .model-row:enabled[aria-pressed="true"]',
    );
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [loading, menu]);
  return popup;
}
