import type { Editor } from "@tiptap/core";
import {
  Bold,
  Check,
  ChevronDown,
  Italic,
  Link2,
  Link2Off,
  X,
} from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { safeLink } from "./PromptExtras";

export function SelectionToolbar({
  editor,
  zh,
}: {
  editor: Editor;
  zh: boolean;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<DOMRect>();
  const [mode, setMode] = useState<"bar" | "link" | "block">("bar");
  const [url, setUrl] = useState("");
  const [invalid, setInvalid] = useState(false);
  const link = zh ? "链接" : "Link";
  const blocks = zh
    ? ["正文", "标题 1", "标题 2", "标题 3"]
    : ["Text", "Heading 1", "Heading 2", "Heading 3"];
  const level = editor.getAttributes("heading").level ?? 0;

  useLayoutEffect(() => {
    const viewport = window.visualViewport;
    const node = editor.view.dom;
    const hide = () => {
      setAnchor(undefined);
      setMode("bar");
    };
    const update = () => {
      if (editor.isDestroyed || editor.state.selection.empty) return hide();
      const { from, to } = editor.state.selection;
      if (
        !editor.isEditable ||
        editor.isActive("codeBlock") ||
        !editor.state.doc.textBetween(from, to).trim()
      )
        return hide();
      if (!editor.isFocused && !panel.current?.contains(document.activeElement))
        return hide();
      const first = editor.view.coordsAtPos(from);
      const last = editor.view.coordsAtPos(to);
      const rect = node.getBoundingClientRect();
      const top = Math.max(rect.top, first.top);
      const bottom = Math.min(rect.bottom, last.bottom);
      if (bottom <= top) return hide();
      const center =
        first.top === last.top
          ? (first.left + last.right) / 2
          : rect.left + rect.width / 2;
      setAnchor(new DOMRect(center, top, 0, bottom - top));
    };
    const selection = () => {
      setMode("bar");
      update();
    };
    const outside = (event: Event) => {
      if (
        !panel.current?.contains(event.target as Node) &&
        !node.contains(event.target as Node)
      )
        hide();
    };
    const keys = (e: KeyboardEvent) => {
      if (e.isComposing || editor.isDestroyed) return;
      if (e.key === "Escape" && panel.current) {
        e.preventDefault();
        editor.commands.focus();
        hide();
      } else if (
        (e.ctrlKey || e.metaKey) &&
        e.key.toLowerCase() === "k" &&
        editor.isFocused &&
        panel.current
      ) {
        e.preventDefault();
        e.stopPropagation();
        openLink();
      }
    };
    editor.on("selectionUpdate", selection).on("update", update);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    document.addEventListener("keydown", keys, true);
    document.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    viewport?.addEventListener("resize", update);
    viewport?.addEventListener("scroll", update);
    return () => {
      editor.off("selectionUpdate", selection).off("update", update);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
      document.removeEventListener("keydown", keys, true);
      document.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
      viewport?.removeEventListener("resize", update);
      viewport?.removeEventListener("scroll", update);
    };
  }, [editor]);

  useLayoutEffect(() => {
    const box = panel.current;
    if (!box || !anchor) return;
    const viewport = window.visualViewport;
    const left = (viewport?.offsetLeft ?? 0) + 8;
    const top = (viewport?.offsetTop ?? 0) + 8;
    const right = left + (viewport?.width ?? innerWidth) - 16;
    const bottom = top + (viewport?.height ?? innerHeight) - 16;
    const above = anchor.top - box.offsetHeight - 9;
    box.style.left =
      Math.max(
        left,
        Math.min(anchor.x - box.offsetWidth / 2, right - box.offsetWidth),
      ) + "px";
    const y = Math.max(
      top,
      above >= top
        ? above
        : Math.min(anchor.bottom + 9, bottom - box.offsetHeight),
    );
    box.style.top = y + "px";
    const menu = box.querySelector<HTMLElement>(".format-blocks");
    if (menu) {
      const below = bottom - y - box.offsetHeight;
      const flip = y - top < menu.offsetHeight + 6 && below > y - top;
      menu.style.maxHeight = Math.max(0, (flip ? below : y - top) - 6) + "px";
      menu.style.bottom = flip ? "auto" : "calc(100% + 6px)";
      menu.style.top = flip ? "calc(100% + 6px)" : "auto";
    }
  }, [anchor, mode, invalid]);

  function openLink() {
    setUrl(editor.getAttributes("link").href ?? "");
    setInvalid(false);
    setMode("link");
  }
  function applyLink() {
    const href = url.trim();
    if (!safeLink(href)) return setInvalid(true);
    editor.chain().focus().setLink({ href }).run();
    setMode("bar");
  }
  if (!anchor || editor.isDestroyed) return null;
  return createPortal(
    <div
      ref={panel}
      className="format-panel"
      role="toolbar"
      aria-label={zh ? "文字格式" : "Formatting"}
      onMouseDown={(e) => {
        if (!(e.target instanceof HTMLInputElement)) e.preventDefault();
      }}
    >
      {mode === "link" ? (
        <>
          <input
            autoFocus
            aria-label={zh ? "链接地址" : "URL"}
            type="url"
            value={url}
            placeholder="https://"
            aria-invalid={invalid}
            onChange={(e) => {
              setInvalid(false);
              setUrl(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                applyLink();
              }
            }}
          />
          <button
            type="button"
            aria-label={zh ? "应用链接" : "Apply link"}
            onClick={applyLink}
          >
            <Check size={17} />
          </button>
          {editor.isActive("link") && (
            <button
              type="button"
              aria-label={zh ? "取消链接" : "Unlink"}
              onClick={() => {
                editor.chain().focus().unsetLink().run();
                setMode("bar");
              }}
            >
              <Link2Off size={17} />
            </button>
          )}
          <button
            type="button"
            aria-label={zh ? "关闭" : "Close"}
            onClick={() => {
              setMode("bar");
              editor.commands.focus();
            }}
          >
            <X size={16} />
          </button>
          {invalid && (
            <small role="alert">
              {zh
                ? "请输入有效的 HTTP 或 HTTPS 地址"
                : "Enter an HTTP or HTTPS URL"}
            </small>
          )}
        </>
      ) : (
        <>
          <button
            type="button"
            title={link}
            aria-label={link}
            aria-pressed={editor.isActive("link")}
            onClick={openLink}
          >
            <Link2 size={19} />
          </button>
          {(["bold", "italic"] as const).map((mark, i) => {
            const name = zh ? ["加粗", "斜体"][i] : ["Bold", "Italic"][i];
            const Icon = i ? Italic : Bold;
            return (
              <button
                type="button"
                key={mark}
                title={name}
                aria-label={name}
                aria-pressed={editor.isActive(mark)}
                onClick={() => editor.chain().focus().toggleMark(mark).run()}
              >
                <Icon size={18} strokeWidth={i ? 2 : 2.8} />
              </button>
            );
          })}
          <button
            type="button"
            className="format-style"
            aria-expanded={mode === "block"}
            onClick={() => setMode(mode === "block" ? "bar" : "block")}
          >
            {blocks[level] ?? "H" + level}
            <ChevronDown size={14} />
          </button>
          {mode === "block" && (
            <div className="format-blocks">
              {blocks.map((label, n) => (
                <button
                  type="button"
                  key={n}
                  aria-pressed={n === level}
                  onClick={() => {
                    const chain = editor.chain().focus();
                    if (n) chain.setHeading({ level: n as 1 | 2 | 3 }).run();
                    else chain.setParagraph().run();
                    setMode("bar");
                  }}
                >
                  {label}
                  {level === n && <Check size={14} />}
                </button>
              ))}
            </div>
          )}
        </>
      )}
    </div>,
    editor.view.dom.closest(".rover-root") ?? document.body,
  );
}
