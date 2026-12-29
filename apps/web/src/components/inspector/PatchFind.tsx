import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Search, X } from "lucide-react";
import type { GitFileDiff, GitDiffLine } from "@prism-rover/protocol";
import { useKeyActions } from "@/shortcuts/actions";
import { Action, Field } from "../ui/Controls";
import { findPatchLines } from "./patchFind.logic";
import "./patchFind.css";

export function usePatchFind(
  zh: boolean,
  file: GitFileDiff | undefined,
  split: boolean,
  scope: string,
) {
  const root = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const restore = useRef<HTMLElement | null>(null);
  const [search, change] = useState<{
    scope: string;
    query: string;
    index: number;
  }>();
  const enabled = !!file && !file.preview && !!file.hunks.length;
  const active = enabled && search?.scope === scope ? search : undefined;
  const term = active?.query ?? "";
  const matches = useMemo(
    () => findPatchLines(file?.hunks ?? [], term, split),
    [file?.hunks, term, split],
  );
  const count = matches.size;
  const index = Math.min(active?.index ?? 0, Math.max(count - 1, 0));
  const label = zh ? "在当前文件的更改中查找" : "Find in this diff";

  useEffect(() => {
    if (search && !active) change(undefined);
  }, [search, active]);
  useEffect(() => {
    if (count)
      root.current
        ?.querySelector("mark[data-match=current]")
        ?.scrollIntoView({ block: "nearest", inline: "center" });
  }, [matches, index, count]);

  function open() {
    if (field.current) {
      field.current.focus();
      field.current.select();
      return;
    }
    restore.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    change({ scope, query: "", index: 0 });
  }
  function close() {
    change(undefined);
    const previous = restore.current;
    (previous && root.current?.contains(previous)
      ? previous
      : root.current
    )?.focus({ preventScroll: true });
    restore.current = null;
  }
  useKeyActions(({ action, target }) => {
    if (action !== "find" || !root.current?.contains(target)) return false;
    // Never route a scoped search from a binary file to the chat transcript.
    if (!enabled) return false;
    open();
    return true;
  });

  function move(dir: number) {
    if (!active || !count) return;
    change({ ...active, index: (index + dir + count) % count });
  }
  const trigger = enabled && (
    <Action
      aria-label={label}
      title={label}
      aria-expanded={!!active}
      onClick={active ? close : open}
      className="patch-search-open"
    >
      <Search size={14} />
    </Action>
  );
  const bar = active && (
    <div
      role="search"
      className="patch-find"
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === "Escape") {
          e.stopPropagation();
          e.preventDefault();
          close();
        }
      }}
    >
      <label>
        <Search size={14} />
        <Field
          ref={field}
          autoFocus
          value={term}
          aria-label={label}
          placeholder={label}
          autoComplete="off"
          spellCheck={false}
          maxLength={256}
          onChange={(e) => change({ scope, query: e.target.value, index: 0 })}
          onKeyDown={(e) => {
            if (
              e.key === "Enter" &&
              !e.nativeEvent.isComposing &&
              e.keyCode !== 229
            ) {
              e.stopPropagation();
              e.preventDefault();
              move(e.shiftKey ? -1 : 1);
            }
          }}
        />
      </label>
      <span role="status">
        {term &&
          (count ? index + 1 + " / " + count : zh ? "无匹配" : "No results")}
      </span>
      <Action
        disabled={!count}
        aria-label={zh ? "上一行匹配" : "Previous matching line"}
        onClick={() => move(-1)}
      >
        <ArrowUp size={14} />
      </Action>
      <Action
        disabled={!count}
        aria-label={zh ? "下一行匹配" : "Next matching line"}
        onClick={() => move(1)}
      >
        <ArrowDown size={14} />
      </Action>
      <Action
        aria-label={zh ? "关闭更改查找" : "Close diff search"}
        onClick={close}
      >
        <X size={14} />
      </Action>
    </div>
  );
  function content(line?: GitDiffLine) {
    if (!line) return "";
    const hit = matches.get(line);
    if (!hit) return line.content;
    const { start, end } = hit;
    return (
      <>
        {line.content.slice(0, start)}
        <mark data-match={hit.index === index ? "current" : "hit"}>
          {line.content.slice(start, end)}
        </mark>
        {line.content.slice(end)}
      </>
    );
  }
  return { root, trigger, bar, content };
}
