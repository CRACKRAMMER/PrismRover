import { useEffect, useMemo, useState } from "react";
import {
  BookOpen,
  Bot,
  Clock,
  Compass,
  FileCode2,
  FolderGit2,
  Layers,
  Pin,
  Plus,
  RefreshCw,
  Save,
  ShieldCheck,
  Sparkles,
  Trash2,
  Wrench,
} from "lucide-react";
import { Checkbox, Tag } from "@crackrammer/prism-design-react";
import type { GlobalMemoryEntry } from "@prism-rover/protocol";
import { Action, Choice, Field, TextField } from "@/components/ui/Controls";
import { ExpandSidebar, ResumePanel } from "@/components/canvas/WorkspaceStart";
import { EventTimeline } from "@/components/canvas/EventTimeline";
import { BottomInteractionDock } from "@/components/canvas/BottomInteractionDock";
import { Composer } from "@/components/canvas/Composer";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import { useV2Store } from "@/store/useV2Store";

type RoverTab = "chat" | "context";

const ROVER_WRITE_TOOLS = new Set([
  "rover_save_memory",
  "rover_create_schedule",
  "rover_upsert_bot",
  "rover_dispatch_worker",
]);

export function RoverWorkspace() {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const viewOnly = useWorkbenchStore((s) => s.access === "view");
  const threads = useWorkbenchStore((s) => s.threads);
  const threadEvents = useWorkbenchStore((s) => s.threadEvents);
  const worktrees = useWorkbenchStore((s) => s.worktrees);
  const setWorkspaceView = useWorkbenchStore((s) => s.setWorkspaceView);
  const selectWorktree = useWorkbenchStore((s) => s.selectWorktree);
  const openFileInEditor = useWorkbenchStore((s) => s.openFileInEditor);
  const sendPrompt = useWorkbenchStore((s) => s.sendPrompt);

  const overview = useV2Store((s) => s.roverOverview);
  const contextHub = useV2Store((s) => s.contextHub);
  const loadingHub = useV2Store((s) => !!s.loading.contextHub);
  const refreshRoverOverview = useV2Store((s) => s.refreshRoverOverview);
  const refreshContextHub = useV2Store((s) => s.refreshContextHub);
  const ensureRoverThread = useV2Store((s) => s.ensureRoverThread);
  const upsertGlobalMemory = useV2Store((s) => s.upsertGlobalMemory);
  const deleteGlobalMemory = useV2Store((s) => s.deleteGlobalMemory);

  const [tab, setTab] = useState<RoverTab>("chat");
  const [catFilter, setCatFilter] = useState<string>("all");
  const [skillQuery, setSkillQuery] = useState("");
  const [editingMem, setEditingMem] = useState<Partial<GlobalMemoryEntry> | null>(
    null,
  );
  const [memTitle, setMemTitle] = useState("");
  const [memCat, setMemCat] = useState("preference");
  const [memContent, setMemContent] = useState("");
  const [memPinned, setMemPinned] = useState(true);
  const [expandedFile, setExpandedFile] = useState<string | null>(null);

  const roverThread = threads.find((t) => t.id === "rover_main");
  const roverEvents = roverThread ? (threadEvents[roverThread.id] ?? []) : [];

  useEffect(() => {
    void refreshRoverOverview();
    void refreshContextHub();
    void ensureRoverThread();
  }, [refreshRoverOverview, refreshContextHub, ensureRoverThread]);

  useEffect(() => {
    if (tab === "chat" && roverThread) {
      if (useWorkbenchStore.getState().activeThreadId !== roverThread.id) {
        useWorkbenchStore.setState({ activeThreadId: roverThread.id });
      }
    }
  }, [tab, roverThread]);

  const startNewMemory = () => {
    setEditingMem({});
    setMemTitle("");
    setMemCat("preference");
    setMemContent("");
    setMemPinned(true);
  };

  const editExistingMemory = (m: GlobalMemoryEntry) => {
    setEditingMem(m);
    setMemTitle(m.title);
    setMemCat(m.category || "preference");
    setMemContent(m.content);
    setMemPinned(m.pinned);
  };

  const handleSaveMemory = async () => {
    if (!memTitle.trim() || !memContent.trim()) return;
    const saved = await upsertGlobalMemory({
      id: editingMem?.id,
      title: memTitle.trim(),
      category: memCat,
      content: memContent.trim(),
      pinned: memPinned,
      source: editingMem?.source || "user",
    });
    if (saved) setEditingMem(null);
  };

  const togglePin = async (m: GlobalMemoryEntry) => {
    await upsertGlobalMemory({ ...m, pinned: !m.pinned });
  };

  const openDiscoveredFile = async (repoId: string, relPath: string) => {
    const wt =
      worktrees.find((w) => w.repoId === repoId && w.isMain) ??
      worktrees.find((w) => w.repoId === repoId);
    if (!wt) return;
    await selectWorktree(wt.id);
    openFileInEditor(relPath);
  };

  const sendStarterPrompt = async (prompt: string) => {
    const th = roverThread ?? (await ensureRoverThread());
    if (!th) return;
    useWorkbenchStore.setState({ activeThreadId: th.id });
    await sendPrompt(prompt, "execute");
  };

  const filteredGlobalMemories = useMemo(() => {
    const list = contextHub?.globalMemories ?? [];
    if (catFilter === "all") return list;
    return list.filter((m) => m.category === catFilter);
  }, [contextHub?.globalMemories, catFilter]);

  const filteredSkills = useMemo(() => {
    const list = contextHub?.skills ?? [];
    const q = skillQuery.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        s.provider.toLowerCase().includes(q),
    );
  }, [contextHub?.skills, skillQuery]);

  const totalContextItems =
    (contextHub?.globalMemories.length ?? 0) +
    (contextHub?.repoMemories.length ?? 0) +
    (contextHub?.discoveredFiles.length ?? 0);

  const starterPrompts = zh
    ? [
        "总结我所有项目当前的活跃任务、待审批项与主要阻塞点",
        "盘点各仓库的 AGENTS.md、CLAUDE.md 与仓库记忆，列出核心约定",
        "记住我的工程偏好：回复保持简洁中文，改动前先运行单测与 clippy",
        "帮我设计一个每日巡检 Bot 和工作日早 9 点的定时任务方案",
      ]
    : [
        "Summarize active work, pending approvals, and blockers across all my repos",
        "Audit AGENTS.md, CLAUDE.md, and repo memories across my projects",
        "Remember my preference: concise answers, always run tests before commit",
        "Help me design a daily triage Bot and weekday 9am automation schedule",
      ];

  return (
    <main className="flex min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {/* Unified Header Bar */}
      <header className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 sm:px-5">
        <div className="flex min-w-0 items-center gap-2">
          <ExpandSidebar />
          <Sparkles className="h-4 w-4 shrink-0 text-[var(--accent-sky)]" />
          <h2 className="truncate text-[13.5px] font-semibold tracking-tight text-[var(--text-primary)]">
            Rover
          </h2>
          <span className="hidden text-[11.5px] text-[var(--text-muted)] md:inline">
            {zh ? "跨项目总控与统一上下文大脑" : "Chief-of-Staff & Unified Context Brain"}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <div
            role="tablist"
            aria-label="Rover views"
            className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-sidebar)] p-0.5 text-[11.5px]"
          >
            <Action
              type="button"
              role="tab"
              aria-selected={tab === "chat"}
              onClick={() => setTab("chat")}
              className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
                tab === "chat"
                  ? "bg-[var(--bg-canvas)] text-[var(--text-primary)] shadow-xs"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              {zh ? "与 Rover 对话" : "Chat"}
            </Action>
            <Action
              type="button"
              role="tab"
              aria-selected={tab === "context"}
              onClick={() => {
                setTab("context");
                void refreshContextHub();
              }}
              className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition-colors ${
                tab === "context"
                  ? "bg-[var(--bg-canvas)] text-[var(--text-primary)] shadow-xs"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              <span>{zh ? "统一上下文中心" : "Context Hub"}</span>
              {totalContextItems > 0 && (
                <span className="font-mono-num text-[10.5px] text-[var(--accent-sky)]">
                  {totalContextItems}
                </span>
              )}
            </Action>
          </div>
          <Action
            type="button"
            title={zh ? "刷新工作台总览与上下文" : "Refresh overview & context"}
            onClick={() => {
              void refreshRoverOverview();
              void refreshContextHub();
            }}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loadingHub ? "animate-spin" : ""}`} />
          </Action>
          <ResumePanel />
        </div>
      </header>

      {/* Live Workbench Context Strip */}
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)]/60 px-3 py-1.5 text-[11px] sm:px-5">
        <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[var(--text-secondary)]">
          <FolderGit2 className="h-3 w-3 text-[var(--accent-sky)]" />
          <span className="font-mono-num">
            {overview?.repoCount ?? 0} {zh ? "项目" : "repos"}
          </span>
        </span>
        <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[var(--text-secondary)]">
          <Compass className="h-3 w-3 text-[var(--accent-emerald)]" />
          <span className="font-mono-num">
            {overview?.activeThreads ?? 0} {zh ? "运行中" : "active"}
            {(overview?.blockedThreads ?? 0) > 0
              ? ` · ${overview?.blockedThreads} ${zh ? "待审批" : "blocked"}`
              : ""}
          </span>
        </span>
        <Action
          type="button"
          onClick={() => setTab("context")}
          className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <BookOpen className="h-3 w-3 text-[var(--accent-violet)]" />
          <span className="font-mono-num">
            {(overview?.globalMemoryCount ?? 0) + (overview?.repoMemoryCount ?? 0)}{" "}
            {zh ? "记忆" : "memories"}
          </span>
          {!!contextHub?.estimatedPinnedTokens && (
            <span className="font-mono-num text-[var(--text-muted)]">
              (~{contextHub.estimatedPinnedTokens} tok)
            </span>
          )}
        </Action>
        <Action
          type="button"
          onClick={() => setWorkspaceView("bots")}
          className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <Bot className="h-3 w-3 text-[var(--accent-amber)]" />
          <span className="font-mono-num">
            {overview?.botCount ?? 0} Bots
          </span>
        </Action>
        <Action
          type="button"
          onClick={() => setWorkspaceView("automations")}
          className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <Clock className="h-3 w-3 text-[var(--text-muted)]" />
          <span className="font-mono-num">
            {overview?.scheduleCount ?? 0} {zh ? "定时" : "schedules"}
          </span>
        </Action>
      </div>

      {/* Sub-tab 1: Chief-of-Staff Chat */}
      {tab === "chat" ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {roverThread && roverEvents.length > 0 ? (
            <EventTimeline key={roverThread.id} thread={roverThread} />
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center overflow-y-auto px-5 py-8">
              <div className="w-full max-w-2xl space-y-5 text-center">
                <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-2xl border border-[var(--accent-sky)]/30 bg-[var(--accent-sky)]/10 text-[var(--accent-sky)]">
                  <Sparkles className="h-5 w-5" />
                </div>
                <div className="space-y-1.5">
                  <h3 className="text-[18px] font-semibold tracking-tight text-[var(--text-primary)]">
                    {zh
                      ? "你好，我是 Rover —— 你的跨项目总控大脑"
                      : "Hi, I'm Rover — your cross-project Chief-of-Staff"}
                  </h3>
                  <p className="mx-auto max-w-xl text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
                    {zh
                      ? "我统一感知所有仓库、线程、个人记忆、AGENTS.md 约定、Bots 与定时任务。读取和汇总随时执行；保存记忆、建定时或派发任务将统一走底部权限确认。"
                      : "I maintain unified visibility across all repositories, threads, personal memories, AGENTS.md rules, Bots, and schedules. Reads run freely; writes route through your approval dock."}
                  </p>
                </div>
                <div className="grid grid-cols-1 gap-2 text-left sm:grid-cols-2">
                  {starterPrompts.map((p) => (
                    <Action
                      key={p}
                      type="button"
                      disabled={viewOnly}
                      onClick={() => void sendStarterPrompt(p)}
                      className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2.5 text-left text-[12px] leading-snug text-[var(--text-primary)] transition-colors hover:border-[var(--accent-sky)]/40 hover:bg-[var(--bg-hover)] disabled:opacity-40"
                    >
                      {p}
                    </Action>
                  ))}
                </div>
              </div>
            </div>
          )}

          {roverThread && (
            <div className="conversation-dock">
              <BottomInteractionDock key={roverThread.id} thread={roverThread} />
              <Composer key={roverThread.id + ":composer"} thread={roverThread} />
            </div>
          )}
        </div>
      ) : (
        /* Sub-tab 2: Unified Context Hub */
        <div className="flex-1 overflow-y-auto px-4 py-4 sm:px-6">
          <div className="mx-auto max-w-4xl space-y-6">
            {/* Summary Metrics */}
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                <div className="text-[11px] text-[var(--text-muted)]">
                  {zh ? "全局个人记忆" : "Global Memories"}
                </div>
                <div className="font-mono-num mt-1 text-[18px] font-semibold text-[var(--text-primary)]">
                  {contextHub?.globalMemories.length ?? 0}
                </div>
              </div>
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                <div className="text-[11px] text-[var(--text-muted)]">
                  {zh ? "跨仓约定文件" : "Repo Context Files"}
                </div>
                <div className="font-mono-num mt-1 text-[18px] font-semibold text-[var(--text-primary)]">
                  {contextHub?.discoveredFiles.length ?? 0}
                </div>
              </div>
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                <div className="text-[11px] text-[var(--text-muted)]">
                  {zh ? "已加载 Skills / MCP" : "Skills & MCP Tools"}
                </div>
                <div className="font-mono-num mt-1 text-[18px] font-semibold text-[var(--text-primary)]">
                  {(contextHub?.skills.length ?? 0) +
                    (contextHub?.mcpTools.length ?? 0)}
                </div>
              </div>
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                <div className="text-[11px] text-[var(--text-muted)]">
                  {zh ? "置顶自动注入预算" : "Pinned Injection"}
                </div>
                <div className="font-mono-num mt-1 text-[18px] font-semibold text-[var(--accent-sky)]">
                  ~{contextHub?.estimatedPinnedTokens ?? 0} tok
                </div>
              </div>
            </div>

            {/* Section 1: Global Personal Memories */}
            <section className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <BookOpen className="h-4 w-4 text-[var(--accent-violet)]" />
                  <h3 className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                    {zh ? "全局个人记忆（跨所有项目自动生效）" : "Global Personal Memory (Across All Repos)"}
                  </h3>
                </div>
                <div className="flex items-center gap-1.5">
                  <Choice
                    aria-label={zh ? "筛选记忆类别" : "Filter category"}
                    value={catFilter}
                    onChange={(e) => setCatFilter(e.target.value)}
                    className="text-[11.5px]"
                  >
                    <option value="all">{zh ? "全部类别" : "All categories"}</option>
                    <option value="preference">{zh ? "个人偏好" : "Preference"}</option>
                    <option value="workflow">{zh ? "工作流规范" : "Workflow"}</option>
                    <option value="fact">{zh ? "背景事实" : "Fact"}</option>
                    <option value="daily">{zh ? "阶段备忘" : "Daily note"}</option>
                  </Choice>
                  {!viewOnly && (
                    <Action
                      type="button"
                      onClick={startNewMemory}
                      className="inline-flex items-center gap-1 rounded-lg bg-[var(--btn-primary-bg)] px-2.5 py-1.5 text-[11.5px] font-semibold text-[var(--btn-primary-fg)]"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>{zh ? "新建全局记忆" : "New Memory"}</span>
                    </Action>
                  )}
                </div>
              </div>

              {editingMem && (
                <div className="space-y-2.5 rounded-xl border border-[var(--accent-sky)]/45 bg-[var(--bg-surface)] p-3.5">
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                    <Field
                      value={memTitle}
                      onChange={(e) => setMemTitle(e.target.value)}
                      placeholder={zh ? "记忆标题（如：PR 提交风格 / 常用测试命令）" : "Memory title"}
                      className="sm:col-span-2"
                    />
                    <Choice
                      value={memCat}
                      onChange={(e) => setMemCat(e.target.value)}
                    >
                      <option value="preference">{zh ? "个人偏好" : "Preference"}</option>
                      <option value="workflow">{zh ? "工作流规范" : "Workflow"}</option>
                      <option value="fact">{zh ? "背景事实" : "Fact"}</option>
                      <option value="daily">{zh ? "阶段备忘" : "Daily note"}</option>
                    </Choice>
                  </div>
                  <TextField
                    rows={4}
                    value={memContent}
                    onChange={(e) => setMemContent(e.target.value)}
                    placeholder={
                      zh
                        ? "记录希望 Rover 及所有 Agent 长期记住的规则、技术栈偏好或个人约定…"
                        : "Write conventions, preferences, or context all agents should remember…"
                    }
                  />
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="flex items-center gap-2 text-[12px] text-[var(--text-secondary)]">
                      <Checkbox
                        wrapLabel={false}
                        checked={memPinned}
                        onChange={(e) => setMemPinned(e.target.checked)}
                      />
                      <span>
                        {zh
                          ? "置顶并自动注入所有项目线程（同时镜像为本地 Markdown 文件）"
                          : "Pin & auto-inject across all project threads (mirrored as Markdown)"}
                      </span>
                    </label>
                    <div className="flex items-center gap-1.5">
                      <Action type="button" onClick={() => setEditingMem(null)}>
                        {zh ? "取消" : "Cancel"}
                      </Action>
                      <Action
                        type="button"
                        disabled={!memTitle.trim() || !memContent.trim()}
                        onClick={() => void handleSaveMemory()}
                        className="inline-flex items-center gap-1 rounded-lg bg-[var(--btn-primary-bg)] px-3 py-1.5 text-[11.5px] font-semibold text-[var(--btn-primary-fg)] disabled:opacity-40"
                      >
                        <Save className="h-3.5 w-3.5" />
                        <span>{zh ? "保存记忆" : "Save"}</span>
                      </Action>
                    </div>
                  </div>
                </div>
              )}

              <div className="space-y-2">
                {filteredGlobalMemories.map((m) => (
                  <div
                    key={m.id}
                    className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <Action
                        type="button"
                        onClick={() => !viewOnly && editExistingMemory(m)}
                        className="min-w-0 flex-1 text-left"
                      >
                        <div className="flex flex-wrap items-center gap-1.5">
                          {m.pinned && (
                            <Pin className="h-3.5 w-3.5 text-[var(--accent-amber)]" />
                          )}
                          <span className="font-semibold text-[var(--text-primary)]">
                            {m.title}
                          </span>
                          <Tag color="primary">{m.category}</Tag>
                          {m.source && (
                            <span className="font-mono-num text-[10.5px] text-[var(--text-muted)]">
                              via {m.source}
                            </span>
                          )}
                        </div>
                        <p className="mt-1.5 whitespace-pre-wrap text-[12px] leading-relaxed text-[var(--text-secondary)]">
                          {m.content}
                        </p>
                      </Action>
                      {!viewOnly && (
                        <div className="flex shrink-0 items-center gap-1">
                          <Action
                            type="button"
                            title={m.pinned ? (zh ? "取消置顶" : "Unpin") : (zh ? "置顶自动注入" : "Pin")}
                            onClick={() => void togglePin(m)}
                            className={`rounded-md p-1.5 hover:bg-[var(--bg-hover)] ${
                              m.pinned
                                ? "text-[var(--accent-amber)]"
                                : "text-[var(--text-muted)]"
                            }`}
                          >
                            <Pin className="h-3.5 w-3.5" />
                          </Action>
                          <Action
                            type="button"
                            title={zh ? "删除记忆" : "Delete memory"}
                            onClick={() => void deleteGlobalMemory(m.id)}
                            className="rounded-md p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--accent-rose)]"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Action>
                        </div>
                      )}
                    </div>
                  </div>
                ))}
                {filteredGlobalMemories.length === 0 && !editingMem && (
                  <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-6 text-center text-[12px] text-[var(--text-muted)]">
                    {zh
                      ? "尚未创建全局个人记忆。点击右上角「新建全局记忆」，或在对话中告诉 Rover 你的偏好。"
                      : "No global memories yet. Add one above or ask Rover in chat to remember your preferences."}
                  </div>
                )}
              </div>
            </section>

            {/* Section 2: Discovered Repo Context Files */}
            <section className="space-y-3">
              <div className="flex items-center gap-2">
                <FileCode2 className="h-4 w-4 text-[var(--accent-emerald)]" />
                <h3 className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                  {zh
                    ? "跨项目自动发现的上下文与规则文件 (AGENTS.md / CLAUDE.md / prover.yaml / .prover/memory)"
                    : "Auto-Discovered Repository Context Files"}
                </h3>
              </div>
              {(contextHub?.discoveredFiles.length ?? 0) === 0 ? (
                <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-5 text-center text-[12px] text-[var(--text-muted)]">
                  {zh
                    ? "当前已打开的项目中未检测到 AGENTS.md / CLAUDE.md / prover.yaml / .prover/memory/。"
                    : "No AGENTS.md, CLAUDE.md, prover.yaml, or .prover/memory/ files detected in open repositories."}
                </div>
              ) : (
                <div className="space-y-2">
                  {contextHub!.discoveredFiles.map((f) => {
                    const key = `${f.repoId}:${f.path}`;
                    const isOpen = expandedFile === key;
                    return (
                      <div
                        key={key}
                        className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <Action
                            type="button"
                            onClick={() => setExpandedFile(isOpen ? null : key)}
                            className="flex min-w-0 flex-1 items-center gap-2 text-left"
                          >
                            <Tag color="default">{f.repoName}</Tag>
                            <span className="font-mono-num truncate text-[12px] font-medium text-[var(--text-primary)]">
                              {f.path}
                            </span>
                            <span className="font-mono-num text-[10.5px] text-[var(--text-muted)]">
                              {(f.sizeBytes / 1024).toFixed(1)} KB
                            </span>
                          </Action>
                          <Action
                            type="button"
                            onClick={() => void openDiscoveredFile(f.repoId, f.path)}
                            className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                          >
                            {zh ? "在编辑器中打开" : "Open in Editor"}
                          </Action>
                        </div>
                        {isOpen && f.preview && (
                          <pre className="font-mono-num mt-2 max-h-48 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-2.5 text-[11px] leading-relaxed text-[var(--text-secondary)] whitespace-pre-wrap">
                            {f.preview}
                          </pre>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            {/* Section 3: Skills & MCP Tools Inventory */}
            <section className="space-y-3 pb-6">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Layers className="h-4 w-4 text-[var(--accent-sky)]" />
                  <h3 className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                    {zh ? "已挂载 Skills 与 MCP / Rover 元工具目录" : "Installed Skills & MCP / Rover Meta-Tools"}
                  </h3>
                </div>
                <Field
                  type="search"
                  value={skillQuery}
                  onChange={(e) => setSkillQuery(e.target.value)}
                  placeholder={zh ? "筛选 Skill…" : "Filter skills…"}
                  className="w-44 text-[11.5px]"
                />
              </div>

              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 space-y-3">
                <div>
                  <div className="mb-1.5 flex items-center gap-1.5 text-[11px] font-semibold text-[var(--text-muted)]">
                    <Wrench className="h-3.5 w-3.5" />
                    <span>
                      {zh
                        ? "PrismRover 反向 MCP 与 Rover 元工具（写操作受统一权限护栏管控）"
                        : "PrismRover Reverse MCP & Rover Meta-Tools (writes approval-gated)"}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {(contextHub?.mcpTools ?? []).map((tool) => {
                      const isWrite = ROVER_WRITE_TOOLS.has(tool);
                      return (
                        <Tag
                          key={tool}
                          color={isWrite ? "warning" : "primary"}
                        >
                          <span className="font-mono-num inline-flex items-center gap-1">
                            {isWrite && <ShieldCheck className="h-3 w-3" />}
                            {tool}
                          </span>
                        </Tag>
                      );
                    })}
                  </div>
                </div>

                {filteredSkills.length > 0 && (
                  <div className="border-t border-[var(--border-subtle)] pt-2.5">
                    <div className="mb-1.5 text-[11px] font-semibold text-[var(--text-muted)]">
                      {zh ? "已发现的 Agent Slash Skills" : "Discovered Agent Slash Skills"} ({filteredSkills.length})
                    </div>
                    <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                      {filteredSkills.slice(0, 24).map((sk) => (
                        <div
                          key={`${sk.provider}:${sk.name}`}
                          className="flex items-start justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-2.5 py-1.5 text-[11.5px]"
                        >
                          <div className="min-w-0">
                            <div className="font-mono-num truncate font-medium text-[var(--text-primary)]">
                              {sk.name}
                            </div>
                            <div className="truncate text-[10.5px] text-[var(--text-muted)]">
                              {sk.description}
                            </div>
                          </div>
                          <Tag color="default">{sk.provider}</Tag>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </section>
          </div>
        </div>
      )}
    </main>
  );
}
