import { VirtualList } from "@crackrammer/prism-design-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
function highlightLine(line: string): ReactNode {
  // Lightweight tokenizer for Go/TS/Markdown without external highlighter weight
  if (/^\s*(\/\/|#)/.test(line)) {
    return <span className="text-[var(--text-muted)]">{line}</span>;
  }
  const tokens = line.split(
    /(\b(?:package|import|func|type|struct|interface|return|if|else|for|range|defer|go|var|const|nil|true|false|err|error|string|int|int16|bool|export|async|await)\b|"[^"]*"|`[^`]*`)/g,
  );
  return tokens.map((tok, i) => {
    if (
      /^(package|import|func|type|struct|interface|return|if|else|for|range|defer|go|var|const|export|async|await)$/.test(
        tok,
      )
    ) {
      return (
        <span key={i} className="text-[var(--accent-violet)]">
          {tok}
        </span>
      );
    }
    if (/^(nil|true|false|error|string|int|int16|bool)$/.test(tok)) {
      return (
        <span key={i} className="text-[var(--accent-sky)]">
          {tok}
        </span>
      );
    }
    if (/^(".*"|`.*`)$/.test(tok)) {
      return (
        <span key={i} className="text-[var(--accent-emerald)]">
          {tok}
        </span>
      );
    }
    return <span key={i}>{tok}</span>;
  });
}
export function FileLines({
  lines,
  selected,
  edit,
}: {
  lines: string[];
  selected?: number | null;
  edit: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const lastScrolledLineRef = useRef<number | null>(null);
  const [height, setHeight] = useState(300);
  useLayoutEffect(() => {
    const el = box.current!;
    const observer = new ResizeObserver(() => setHeight(el.clientHeight));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (!selected || !box.current) {
      lastScrolledLineRef.current = null;
      return;
    }
    if (lastScrolledLineRef.current === selected) return;
    lastScrolledLineRef.current = selected;
    const el =
      box.current.querySelector<HTMLElement>('[data-slot="viewport"]') ??
      box.current;
    const vh = el.clientHeight || height;
    el.scrollTop = Math.max(0, (selected - 1) * 20 - vh / 3);
  }, [selected, height, lines.length]);
  function render(line: string, i: number) {
    const num = i + 1;
    const hi = selected === num;
    return (
      <div
        key={i}
        aria-current={hi ? 'location' : undefined}
        onDoubleClick={edit}
        className={`flex min-w-max px-2 ${hi ? "bg-[var(--accent-sky)]/15" : "hover:bg-[var(--bg-hover)]/50"}`}
      >
        <span className="w-9 shrink-0 select-none pr-3 text-right text-[10.5px] text-[var(--text-muted)]">
          {num}
        </span>
        <span className="whitespace-pre text-[var(--text-primary)]">
          {line.length > 8192 ? line : highlightLine(line) || " "}
        </span>
      </div>
    );
  }
  return (
    <div
      ref={box}
      className="rover-editor font-mono-num min-h-0 flex-1 overflow-auto text-[11.5px] leading-[20px]"
    >
      {lines.length > 300 ? (
        <VirtualList
          items={lines}
          itemHeight={20}
          itemKey={(_, index) => index}
          height={height}
          renderItem={render}
        />
      ) : (
        lines.map(render)
      )}
    </div>
  );
}
