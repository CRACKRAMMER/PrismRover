import { useEffect, useState } from "react";
import { BookOpen, Pin, Plus, Save, Sparkles, Trash2 } from "lucide-react";
import { Checkbox, Tag } from "@crackrammer/prism-design-react";
import type { RepoMemoryEntry } from "@prism-rover/protocol";
import { Action, Field, TextField } from "@/components/ui/Controls";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import { useV2Store } from "@/store/useV2Store";

export function RepoMemoryPanel() {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const activeRepoId = useWorkbenchStore(
    (s) => s.worktrees.find((w) => w.id === s.activeWorktreeId)?.repoId ?? "",
  );
  const viewOnly = useWorkbenchStore((s) => s.access === "view");
  const setWorkspaceView = useWorkbenchStore((s) => s.setWorkspaceView);

  const memories = useV2Store((s) => s.repoMemories).filter(m => m.repoId === activeRepoId);
  const refreshMemories = useV2Store((s) => s.refreshRepoMemories);
  const upsertMemory = useV2Store((s) => s.upsertRepoMemory);
  const deleteMemory = useV2Store((s) => s.deleteRepoMemory);

  const [busy, setBusy] = useState(false);
  const [confirmId, setConfirmId] = useState("");
  const [editing, setEditing] = useState<RepoMemoryEntry | null>(null);
  const [title, setTitle] = useState("");
  const [fileName, setFileName] = useState("conventions.md");
  const [globs, setGlobs] = useState("**");
  const [content, setContent] = useState("");
  const [pinned, setPinned] = useState(true);

  useEffect(() => {
    setConfirmId("");
    if (activeRepoId) void refreshMemories(activeRepoId);
  }, [activeRepoId, refreshMemories]);

  const startNew = () => {
    setEditing({
      id: "mem_" + Math.random().toString(36).slice(2, 10),
      repoId: activeRepoId,
      fileName: "conventions.md",
      title: "",
      pathGlobs: ["**"],
      category: "convention",
      enabled: true,
      content: "",
      pinned: true,
      updatedAt: new Date().toISOString(),
    });
    setTitle("");
    setFileName(memories.some(m => m.fileName === "conventions.md") ? "" : "conventions.md");
    setGlobs("**");
    setContent("");
    setPinned(true);
  };

  const selectEntry = (m: RepoMemoryEntry) => {
    setEditing(m);
    setTitle(m.title);
    setFileName(m.fileName || m.id + ".md");
    setGlobs((m.pathGlobs ?? []).join(", "));
    setContent(m.content);
    setPinned(m.pinned);
  };

  const handleSave = async () => {
    if (busy || !activeRepoId || !editing || editing.repoId !== activeRepoId || !title.trim()) return;
    setBusy(true);
    const saved = await upsertMemory({
      ...editing,
      repoId: activeRepoId,
      title: title.trim(),
      fileName: fileName.trim().endsWith(".md")
        ? fileName.trim()
        : `${fileName.trim() || "memory"}.md`,
      pathGlobs: globs
        .split(",")
        .map((g) => g.trim())
        .filter(Boolean),
      content,
      pinned,
      updatedAt: new Date().toISOString(),
    });
    setBusy(false);
    if (saved) setEditing(null);
  };

  return (
    <div className="flex h-full flex-col overflow-y-auto px-3 py-2.5 text-[12px] space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
          <BookOpen className="h-4 w-4 text-[var(--accent-emerald)]" />
          <span>{zh ? "仓库级持久记忆 (.prover/memory/)" : "Repository Memory (.prover/memory/)"}</span>
        </div>
        <div className="flex items-center gap-1.5">
          <Action
            type="button"
            onClick={() => setWorkspaceView("rover","context")}
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--accent-sky)] hover:bg-[var(--bg-hover)]"
          >
            <Sparkles className="h-3 w-3" />
            <span>{zh ? "Rover 上下文中心" : "Rover Context"}</span>
          </Action>
          {!viewOnly && activeRepoId && (
            <Action
              type="button"
              onClick={startNew}
              className="inline-flex items-center gap-1 rounded-lg bg-[var(--btn-primary-bg)] px-2.5 py-1 text-[11px] font-semibold text-[var(--btn-primary-fg)]"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{zh ? "新建记忆" : "New Memory"}</span>
            </Action>
          )}
        </div>
      </div>

      {editing && activeRepoId === editing.repoId && !viewOnly && (
        <section className="space-y-2 rounded-xl border border-[var(--accent-sky)]/40 bg-[var(--bg-surface)] p-3">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <Field
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={zh ? "记忆标题（如：API 约定与测试命令）" : "Memory title (e.g., API & test conventions)"}
            />
            <Field
              disabled={!!editing.revision}
              value={fileName}
              onChange={(e) => setFileName(e.target.value)}
              placeholder="conventions.md"
              className="font-mono-num"
            />
          </div>
          <Field
            value={globs}
            onChange={(e) => setGlobs(e.target.value)}
            placeholder={zh ? "适用路径 Glob（逗号分隔，如 src/**, crates/**）" : "Scope globs (comma separated, e.g., src/**, crates/**)"}
            className="font-mono-num text-[11.5px]"
          />
          <TextField
            rows={6}
            value={content}
            onChange={(e) => setContent(e.target.value)}
            placeholder={zh ? "写入架构约束、命名规范或已知陷阱（支持 Markdown）…" : "Write architecture constraints, pitfalls, or commands (Markdown)…"}
            className="font-mono-num text-[11.5px]"
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="flex items-center gap-2 text-[11.5px] text-[var(--text-secondary)]">
              <Checkbox
                wrapLabel={false}
                checked={pinned}
                onChange={(e) => setPinned(e.target.checked)}
              />
              <span>{zh ? "置顶并在每次任务自动注入" : "Pin & auto-inject on every turn"}</span>
            </label>
            <label className="flex items-center gap-2">
              <Checkbox wrapLabel={false} checked={editing.enabled}
                onChange={(e) => setEditing({...editing, enabled:e.target.checked})} />
              {zh ? "启用" : "Enabled"}
            </label>
            <div className="flex items-center gap-1.5">
              <Action type="button" disabled={busy} onClick={() => setEditing(null)}>
                {zh ? "取消" : "Cancel"}
              </Action>
              <Action
                type="button"
                disabled={busy || !title.trim() || !fileName.trim()}
                onClick={() => void handleSave()}
                className="inline-flex items-center gap-1 rounded-lg bg-[var(--btn-primary-bg)] px-2.5 py-1 text-[11.5px] font-semibold text-[var(--btn-primary-fg)]"
              >
                <Save className="h-3.5 w-3.5" />
                <span>{zh ? "保存到仓库" : "Save to Repo"}</span>
              </Action>
            </div>
          </div>
        </section>
      )}

      <div className="space-y-1.5">
        {memories.map((m) => m.metadataInvalid ? (
          <p key={m.id} role="status" className="break-words rounded-xl border border-[var(--border-subtle)] p-2.5 text-[12px]">
            {m.fileName
              ? zh
                ? "此记忆已停用。请在文件中检查 Markdown 文件头 .prover/memory/" + m.fileName
                : "Memory disabled. Check the Markdown header in .prover/memory/" + m.fileName
              : zh ? "此记忆的范围设置无效，已停用。" : "Memory disabled because its scope is invalid."}
          </p>
        ) : (
          <div
            key={m.id}
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5"
          >
            <div className="flex items-start justify-between gap-2">
              <Action
                type="button"
                onClick={() => selectEntry(m)}
                className="min-w-0 flex-1 text-left"
              >
                <div className="flex items-center gap-1.5">
                  {!m.enabled && <Tag>{zh ? "已停用" : "Off"}</Tag>}
                  {m.pinned && <Pin className="h-3 w-3 text-[var(--accent-amber)]" />}
                  <span className="truncate font-semibold text-[var(--text-primary)]">
                    {m.title}
                  </span>
                  <span className="font-mono-num text-[10.5px] text-[var(--text-muted)]">
                    {m.fileName}
                  </span>
                </div>
                <div className="mt-1 flex flex-wrap gap-1">
                  {(m.pathGlobs ?? []).map((g) => (
                    <Tag key={g} color="default">
                      {g}
                    </Tag>
                  ))}
                </div>
                <p className="mt-1.5 line-clamp-3 whitespace-pre-wrap text-[11.5px] text-[var(--text-secondary)]">
                  {m.content}
                </p>
              </Action>
              {!viewOnly && (
                <Action
                  type="button"
                  title={zh ? "删除记忆" : "Delete memory"}
                  onClick={() => setConfirmId(m.id)}
                  className="text-[var(--text-muted)] hover:text-[var(--accent-rose)]"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Action>
              )}
            </div>
            {!viewOnly && confirmId === m.id && (
              <div role="group" className="mt-2 flex flex-wrap items-center gap-2 border-t border-[var(--border-subtle)] pt-2">
                <span className="grow">{zh ? "从项目中删除此记忆文件？" : "Delete this memory file from the project?"}</span>
                <Action disabled={busy} onClick={() => setConfirmId("")}>{zh ? "取消" : "Cancel"}</Action>
                <Action disabled={busy} className="text-[var(--accent-rose)]" onClick={async () => {
                  setBusy(true);
                  const deleted = await deleteMemory(m);
                  setBusy(false);
                  if (deleted) {
                    setConfirmId("");
                    if (m.id === editing?.id) setEditing(null);
                  }
                }}>{zh ? "确认删除" : "Confirm delete"}</Action>
              </div>
            )}
          </div>
        ))}
        {memories.length === 0 && !editing && (
          <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-6 text-center text-[12px] text-[var(--text-muted)]">
            {zh
              ? "尚无仓库记忆。点击右上角「新建记忆」沉淀架构约定，随 Git 同步且按路径自动注入 Agent。"
              : "No repo memories yet. Create one to persist conventions in .prover/memory/ across all agents."}
          </div>
        )}
      </div>
    </div>
  );
}
