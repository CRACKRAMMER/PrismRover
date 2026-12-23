import { useCallback, useEffect, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Copy, MessageSquareDashed, Quote } from "lucide-react";
import { Action } from "@/components/ui/Controls";
import { platform } from "@/platform";
import { useBtwQuickAsk } from "@/store/btwQuickAsk";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";

interface SelectionPopup {
  text: string;
  top: number;
  left: number;
}

function insideAssistantReply(
  node: Node | null,
  container: HTMLElement | null,
): HTMLElement | null {
  if (!node || !container) return null;
  const el =
    node.nodeType === Node.ELEMENT_NODE
      ? (node as HTMLElement)
      : node.parentElement;
  if (!el || !container.contains(el)) return null;
  return el.closest<HTMLElement>(".chat-reply");
}

/**
 * Floating action bar shown above non-empty text selections inside assistant
 * replies (`Quote`, `/btw`, `Copy`). Dismisses on Escape, scroll, or collapse.
 */
export function AssistantSelectionBar({
  containerRef,
  threadId,
}: {
  containerRef: RefObject<HTMLDivElement | null>;
  threadId: string;
}) {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const viewOnly = useWorkbenchStore((s) => s.access === "view");
  const showToast = useWorkbenchStore((s) => s.showToast);
  const [popup, setPopup] = useState<SelectionPopup | null>(null);

  const evaluateSelection = useCallback(() => {
    const container = containerRef.current;
    if (!container) {
      setPopup(null);
      return;
    }
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      setPopup(null);
      return;
    }
    const text = sel.toString().trim();
    if (text.length < 2) {
      setPopup(null);
      return;
    }
    const anchorReply = insideAssistantReply(sel.anchorNode, container);
    const focusReply = insideAssistantReply(sel.focusNode, container);
    if (!anchorReply || anchorReply !== focusReply) {
      setPopup(null);
      return;
    }
    const rect = sel.getRangeAt(0).getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) {
      setPopup(null);
      return;
    }
    const barHalfWidth = 115;
    const clampedLeft = Math.min(
      Math.max(rect.left + rect.width / 2, barHalfWidth + 12),
      window.innerWidth - barHalfWidth - 12,
    );
    const preferredTop = rect.top - 42;
    const top = preferredTop < 56 ? rect.bottom + 8 : preferredTop;
    setPopup({ text, top, left: clampedLeft });
  }, [containerRef]);

  useEffect(() => {
    const container = containerRef.current;
    const hide = () => setPopup(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPopup(null);
    };
    document.addEventListener("mouseup", evaluateSelection);
    document.addEventListener("keyup", evaluateSelection);
    document.addEventListener("selectionchange", evaluateSelection);
    window.addEventListener("keydown", onKey);
    container?.addEventListener("scroll", hide, { passive: true });
    return () => {
      document.removeEventListener("mouseup", evaluateSelection);
      document.removeEventListener("keyup", evaluateSelection);
      document.removeEventListener("selectionchange", evaluateSelection);
      window.removeEventListener("keydown", onKey);
      container?.removeEventListener("scroll", hide);
    };
  }, [containerRef, evaluateSelection]);

  if (!popup) return null;

  const clearSelection = () => {
    window.getSelection()?.removeAllRanges();
    setPopup(null);
  };

  return createPortal(
    <div
      role="toolbar"
      aria-label={zh ? "选中文本操作" : "Selection actions"}
      className="assistant-selection-bar"
      style={{
        top: `${Math.round(popup.top)}px`,
        left: `${Math.round(popup.left)}px`,
        transform: "translateX(-50%)",
      }}
      onMouseDown={(e) => {
        // Keep selection intact until button click runs.
        e.preventDefault();
      }}
    >
      {!viewOnly && (
        <Action
          type="button"
          onClick={() => {
            window.dispatchEvent(
              new CustomEvent("rover-quote-composer", {
                detail: { threadId, text: popup.text },
              }),
            );
            clearSelection();
          }}
        >
          <Quote className="h-3.5 w-3.5" />
          <span>{zh ? "引用回复" : "Quote"}</span>
        </Action>
      )}
      {!viewOnly && (
        <Action
          type="button"
          onClick={() => {
            useBtwQuickAsk.getState().openDraft(threadId, popup.text);
            clearSelection();
          }}
        >
          <MessageSquareDashed className="h-3.5 w-3.5" />
          <span>/btw</span>
        </Action>
      )}
      <Action
        type="button"
        onClick={() => {
          void platform.clipboard.writeText(popup.text).then(
            () => showToast(zh ? "已复制选中内容" : "Selection copied", "success"),
            () => showToast(zh ? "无法访问剪贴板" : "Clipboard unavailable", "error"),
          );
          clearSelection();
        }}
      >
        <Copy className="h-3.5 w-3.5" />
        <span>{zh ? "复制" : "Copy"}</span>
      </Action>
    </div>,
    document.querySelector(".rover-root") ?? document.body,
  );
}
