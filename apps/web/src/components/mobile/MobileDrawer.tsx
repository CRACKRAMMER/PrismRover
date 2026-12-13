import { useCallback, useEffect, useRef } from "react";
import { X } from "lucide-react";
import { PrismLogo } from "@/components/ui/PrismLogo";
import { SidebarContent } from "@/components/layout/Sidebar";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";

/**
 * Native `<dialog>` swipeable slide-out drawer for mobile (< 768px).
 * Follows Modern Web Guidance (`navigation-drawer`): scroll-snap stops +
 * IntersectionObserver state sync + scroll-driven backdrop fade with fallback.
 */
export function MobileDrawer() {
  const t = useT();
  const open = useWorkbenchStore((s) => s.mobileDrawerOpen);
  const setOpen = useWorkbenchStore((s) => s.setMobileDrawerOpen);

  const dialogRef = useRef<HTMLDialogElement>(null);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);

  const slideClose = useCallback(() => {
    const scroller = scrollerRef.current;
    if (!scroller) {
      setOpen(false);
      return;
    }
    scroller.scrollTo({ left: scroller.offsetWidth, behavior: "auto" });
  }, [setOpen]);

  useEffect(() => {
    const dialog = dialogRef.current;
    const scroller = scrollerRef.current;
    const sheet = sheetRef.current;
    if (!dialog || !scroller || !sheet) return;

    const visibleThreshold = 1 / Math.max(1, window.innerWidth);
    const io = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1];
        if (!entry) return;
        if (entry.intersectionRatio < visibleThreshold && dialog.open) {
          dialog.close();
          setOpen(false);
        }
      },
      { root: dialog, threshold: [visibleThreshold, 1] },
    );
    io.observe(sheet);

    const onScrollFallback = () => {
      const ratio = Math.max(0, Math.min(1, 1 - scroller.scrollLeft / Math.max(1, sheet.offsetWidth)));
      dialog.style.setProperty("--drawer-backdrop", String(ratio));
    };
    const needsBackdropFallback = typeof CSS === "undefined" || !CSS.supports("animation-timeline: scroll()");
    if (needsBackdropFallback) scroller.addEventListener("scroll", onScrollFallback, { passive: true });

    const onCancel = (e: Event) => {
      if (e.cancelable) {
        e.preventDefault();
        slideClose();
      }
    };
    dialog.addEventListener("cancel", onCancel);

    return () => {
      io.disconnect();
      if (needsBackdropFallback) scroller.removeEventListener("scroll", onScrollFallback);
      dialog.removeEventListener("cancel", onCancel);
    };
  }, [setOpen, slideClose]);

  useEffect(() => {
    const dialog = dialogRef.current;
    const scroller = scrollerRef.current;
    if (!dialog || !scroller) return;

    if (open && !dialog.open) {
      dialog.showModal();
      void (async () => {
        if (typeof CSS === "undefined" || !CSS.supports("scroll-initial-target", "nearest")) {
          scroller.scrollTo({ left: scroller.offsetWidth, behavior: "instant" as ScrollBehavior });
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        }
        scroller.scrollTo({ left: 0, behavior: "auto" });
      })();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  return (
    <dialog
      ref={dialogRef}
      aria-label={t("mobile.openDrawer")}
      onClick={(e) => {
        if (sheetRef.current && !sheetRef.current.contains(e.target as Node)) {
          slideClose();
        }
      }}
      className="prism-drawer md:hidden"
    >
      <div ref={scrollerRef} className="prism-drawer-scroller">
        <div ref={sheetRef} className="prism-drawer-sheet">
          <div className="flex h-11 shrink-0 items-center justify-between border-b border-[var(--border-subtle)] px-3">
            <div className="flex items-center gap-2">
              <PrismLogo size={16} />
              <span className="text-[13px] font-semibold text-[var(--text-primary)]">PrismRover</span>
            </div>
            <button
              type="button"
              autoFocus
              aria-label={t("modal.close")}
              onClick={slideClose}
              className="prism-focus flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            <SidebarContent onNavigate={slideClose} />
          </div>
        </div>
      </div>
    </dialog>
  );
}
