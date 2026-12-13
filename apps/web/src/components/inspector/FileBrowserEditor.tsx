import { useEffect, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, Eye, FileCode2, Folder, Pencil, Save } from "lucide-react";
import type { FileEntry } from "@prism-rover/protocol";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";

function highlightLine(line: string): ReactNode {
  // Lightweight tokenizer for Go/TS/Markdown without external highlighter weight
  if (/^\s*(\/\/|#)/.test(line)) {
    return <span className="text-[var(--text-muted)]">{line}</span>;
  }
  const tokens = line.split(
    /(\b(?:package|import|func|type|struct|interface|return|if|else|for|range|defer|go|var|const|nil|true|false|err|error|string|int|int16|bool|export|async|await)\b|"[^"]*"|`[^`]*`)/g,
  );
  return tokens.map((tok, i) => {
    if (/^(package|import|func|type|struct|interface|return|if|else|for|range|defer|go|var|const|export|async|await)$/.test(tok)) {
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

export function FileBrowserEditor() {
  const t = useT();
  const transport = useWorkbenchStore((s) => s.transport);
  const activeWorktreeId = useWorkbenchStore((s) => s.activeWorktreeId);
  const selectedFilePath = useWorkbenchStore((s) => s.selectedFilePath);
  const selectedFileLine = useWorkbenchStore((s) => s.selectedFileLine);
  const openFileInEditor = useWorkbenchStore((s) => s.openFileInEditor);
  const showToast = useWorkbenchStore((s) => s.showToast);

  const [entriesByDir, setEntriesByDir] = useState<Record<string, FileEntry[]>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [content, setContent] = useState("");
  const [savedContent, setSavedContent] = useState("");
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);

  const loadDir = async (wtId: string, dir = "") => {
    try {
      const res = await transport.call("fs.listTree", { worktreeId: wtId, path: dir || undefined });
      setEntriesByDir((prev) => ({ ...prev, [dir]: res.entries }));
      return res.entries;
    } catch {
      return [];
    }
  };

  useEffect(() => {
    if (!activeWorktreeId) return;
    setEntriesByDir({});
    void (async () => {
      const root = await loadDir(activeWorktreeId, "");
      for (const e of root) {
        if (e.isDir && expanded[e.path]) {
          const sub = await loadDir(activeWorktreeId, e.path);
          for (const s of sub) if (s.isDir && expanded[s.path]) await loadDir(activeWorktreeId, s.path);
        }
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeWorktreeId, transport]);

  useEffect(() => {
    if (!activeWorktreeId || !selectedFilePath) return;
    let active = true;
    void (async () => {
      try {
        const res = await transport.call("fs.readFile", { worktreeId: activeWorktreeId, path: selectedFilePath });
        if (active) {
          setContent(res.content);
          setSavedContent(res.content);
        }
      } catch (err) {
        if (active) showToast(err instanceof Error ? err.message : String(err), "error");
      }
    })();
    return () => {
      active = false;
    };
  }, [activeWorktreeId, selectedFilePath, transport, showToast]);

  const toggleDir = async (path: string) => {
    const next = !expanded[path];
    setExpanded((prev) => ({ ...prev, [path]: next }));
    if (next && activeWorktreeId && !entriesByDir[path]) {
      await loadDir(activeWorktreeId, path);
    }
  };

  const dirty = content !== savedContent;

  const save = async () => {
    if (!activeWorktreeId || !selectedFilePath || !dirty) return;
    setSaving(true);
    try {
      await transport.call("fs.writeFile", { worktreeId: activeWorktreeId, path: selectedFilePath, content });
      setSavedContent(content);
      showToast(`${selectedFilePath} · ${t("files.saved")}`, "success");
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setSaving(false);
    }
  };

  const renderTree = (dir: string, depth = 0): ReactNode => {
    const list = entriesByDir[dir] ?? [];
    return list.map((entry) => {
      const isOpen = !!expanded[entry.path];
      const active = selectedFilePath === entry.path;
      return (
        <div key={entry.path}>
          <button
            type="button"
            style={{ paddingLeft: `${8 + depth * 12}px` }}
            onClick={() => {
              if (entry.isDir) void toggleDir(entry.path);
              else openFileInEditor(entry.path);
            }}
            className={`font-mono-num flex w-full items-center gap-1.5 py-1 pr-2 text-left text-[11.5px] transition-colors ${
              active
                ? "bg-[var(--bg-hover)] text-[var(--text-primary)] font-medium"
                : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]/60 hover:text-[var(--text-primary)]"
            }`}
          >
            {entry.isDir ? (
              <>
                {isOpen ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
                <Folder className="h-3 w-3 shrink-0 text-[var(--accent-sky)]" />
              </>
            ) : (
              <>
                <span className="w-3 shrink-0" />
                <FileCode2 className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
              </>
            )}
            <span className="truncate">{entry.name}</span>
          </button>
          {entry.isDir && isOpen && renderTree(entry.path, depth + 1)}
        </div>
      );
    });
  };

  const lines = content.split("\n");

  return (
    <div className="flex h-full overflow-hidden bg-[var(--bg-canvas)]">
      {/* File Tree */}
      <div className="w-40 shrink-0 overflow-y-auto border-r border-[var(--border-subtle)] bg-[var(--bg-sidebar)] py-1.5 sm:w-44">
        {renderTree("")}
      </div>

      {/* Editor / Viewer */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {selectedFilePath ? (
          <>
            <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-3 py-1.5">
              <div className="font-mono-num flex min-w-0 items-center gap-2 text-[11.5px]">
                <span className="truncate text-[var(--text-primary)]">{selectedFilePath}</span>
                <span className="shrink-0 text-[10px] text-[var(--text-muted)]">
                  {lines.length} {t("files.lines")}
                </span>
                {dirty && <span className="shrink-0 text-[10px] text-[var(--accent-amber)]">● {t("files.unsaved")}</span>}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setEditing((v) => !v)}
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10.5px] text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
                >
                  {editing ? <Eye className="h-3 w-3" /> : <Pencil className="h-3 w-3" />}
                  <span>{editing ? "Highlight" : "Edit"}</span>
                </button>
                <button
                  type="button"
                  disabled={!dirty || saving}
                  onClick={() => void save()}
                  className="prism-focus inline-flex items-center gap-1 rounded-md bg-[var(--btn-primary-bg)] px-2 py-0.5 text-[10.5px] font-semibold text-[var(--btn-primary-fg)] hover:opacity-90 disabled:opacity-40"
                >
                  <Save className="h-3 w-3" />
                  <span>{t("files.save")}</span>
                </button>
              </div>
            </div>

            {editing ? (
              <textarea
                value={content}
                onChange={(e) => setContent(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                    e.preventDefault();
                    void save();
                  }
                }}
                spellCheck={false}
                className="font-mono-num flex-1 resize-none bg-[var(--bg-canvas)] p-3 text-[12px] leading-relaxed text-[var(--text-primary)] focus:outline-none"
              />
            ) : (
              <div className="font-mono-num flex-1 overflow-auto py-2 text-[11.5px] leading-[1.55]">
                {lines.map((line, i) => {
                  const num = i + 1;
                  const hi = selectedFileLine === num;
                  return (
                    <div
                      key={i}
                      onDoubleClick={() => setEditing(true)}
                      className={`flex px-2 ${hi ? "bg-[var(--accent-sky)]/15" : "hover:bg-[var(--bg-hover)]/50"}`}
                    >
                      <span className="w-9 shrink-0 select-none pr-3 text-right text-[10.5px] text-[var(--text-muted)]">
                        {num}
                      </span>
                      <span className="whitespace-pre text-[var(--text-primary)]">{highlightLine(line) || " "}</span>
                    </div>
                  );
                })}
              </div>
            )}
          </>
        ) : (
          <div className="flex flex-1 items-center justify-center p-6 text-[12px] text-[var(--text-muted)]">
            {t("files.empty")}
          </div>
        )}
      </div>
    </div>
  );
}
