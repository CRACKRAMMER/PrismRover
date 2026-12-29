import { useEffect, useRef } from "react";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { Action, Field } from "@/components/ui/Controls";

interface Props {
  zh: boolean;
  query: string;
  onQueryChange: (q: string) => void;
  matchCount: number;
  activeIndex: number;
  onNext: () => void;
  onPrev: () => void;
  onClose: () => void;
}

export function ThreadFindBar({
  zh,
  query,
  onQueryChange,
  matchCount,
  activeIndex,
  onNext,
  onPrev,
  onClose,
}: Props) {
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  return (
    <div
      role="search"
      aria-label={zh ? "在当前对话中搜索" : "Find in conversation"}
      className="thread-find absolute top-2.5 right-6 z-20 flex items-center gap-1.5 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs shadow-lg"
    >
      <Search size={13} className="shrink-0 text-[var(--text-muted)]" />
      <Field
        ref={inputRef}
        type="search"
        aria-label={zh ? "在会话中查找" : "Find in thread"}
        value={query}
        onChange={(e) => onQueryChange(e.target.value)}
        placeholder={zh ? "搜索消息、命令或输出…" : "Find in thread…"}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === "Escape") {
            e.preventDefault();
            onClose();
          } else if (e.key === "Enter") {
            e.preventDefault();
            if (e.shiftKey) onPrev();
            else onNext();
          }
        }}
        className="w-44 bg-transparent text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none sm:w-56"
      />
      <span className="font-mono-num shrink-0 px-1 text-[11px] text-[var(--text-muted)]">
        {query.trim()
          ? matchCount > 0
            ? `${activeIndex + 1} / ${matchCount}`
            : "0 / 0"
          : ""}
      </span>
      <Action
        type="button"
        disabled={matchCount === 0}
        onClick={onPrev}
        title={zh ? "上一处 (Shift+Enter)" : "Previous (Shift+Enter)"}
        className="rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-40"
      >
        <ChevronUp size={13} />
      </Action>
      <Action
        type="button"
        disabled={matchCount === 0}
        onClick={onNext}
        title={zh ? "下一处 (Enter)" : "Next (Enter)"}
        className="rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] disabled:opacity-40"
      >
        <ChevronDown size={13} />
      </Action>
      <Action
        type="button"
        onClick={onClose}
        title={zh ? "关闭 (Esc)" : "Close (Esc)"}
        className="rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
      >
        <X size={13} />
      </Action>
    </div>
  );
}
