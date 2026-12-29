import { useEffect, useMemo, useRef, useState } from "react";
import {
  BookOpen,
  Bot,
  Clock,
  Compass,
  FileCode2,
  FolderGit2,
  Pin,
  Plus,
  RefreshCw,
  Save,
  Sparkles,
  Trash2,
} from "lucide-react";
import { Checkbox, Tag } from "@crackrammer/prism-design-react";
import type { GlobalMemoryEntry } from "@prism-rover/protocol";
import { Action, Choice, Field, TextField } from "@/components/ui/Controls";
import { ExpandSidebar, ResumePanel } from "@/components/canvas/WorkspaceStart";
import { EventTimeline } from "@/components/canvas/EventTimeline";
import { isEmptyTimelineState } from "@/components/canvas/eventTimeline.logic";
import { BottomInteractionDock } from "@/components/canvas/BottomInteractionDock";
import { BtwQuickAskCard } from "@/components/canvas/BtwQuickAskCard";
import "./rover.css";
import { ToolInventory } from "./ToolInventory";
import { toolInventory } from "./toolInventory.logic";
import { RoverStart } from "./RoverStart";
import { NeedsYouIndicator } from "../canvas/GlobalNeedsYouPopup";
import { Composer } from "@/components/canvas/Composer";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import { useV2Store } from "@/store/useV2Store";

type RoverTab = "chat" | "context";

export function RoverWorkspace() {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const viewOnly = useWorkbenchStore((s) => s.access === "view");
  const threads = useWorkbenchStore((s) => s.threads);
  const threadEvents = useWorkbenchStore((s) => s.threadEvents);
  const worktrees = useWorkbenchStore((s) => s.worktrees);
  const setWorkspaceView = useWorkbenchStore((s) => s.setWorkspaceView);
  const selectWorktree = useWorkbenchStore((s) => s.selectWorktree);
  const openFileInEditor = useWorkbenchStore((s) => s.openFileInEditor);
  const [starting, setStarting] = useState(false);
  const startSide = useRef<((q:string)=>Promise<boolean | undefined>) | null>(null);

  const skillsRevision = useWorkbenchStore(s=>s.skillsRevision);
  const overview = useV2Store((s) => s.roverOverview);
  const contextHub = useV2Store((s) => s.contextHub);
  const loadingHub = useV2Store((s) => !!s.loading.contextHub);
  const refreshRoverOverview = useV2Store((s) => s.refreshRoverOverview);
  const refreshContextHub = useV2Store((s) => s.refreshContextHub);
  const upsertGlobalMemory = useV2Store((s) => s.upsertGlobalMemory);
  const deleteGlobalMemory = useV2Store((s) => s.deleteGlobalMemory);

  const tab = useWorkbenchStore(s => s.roverTab);
  const failed = useV2Store(s => s.contextHubFailed);
  const setTab = (roverTab:RoverTab) => useWorkbenchStore.setState({roverTab});
  const [catFilter, setCatFilter] = useState<string>("all");
  const [editingMem, setEditingMem] = useState<Partial<GlobalMemoryEntry> | null>(
    null,
  );
  const [memTitle, setMemTitle] = useState("");
  const [memCat, setMemCat] = useState("preference");
  const [memContent, setMemContent] = useState("");
  const [memPinned, setMemPinned] = useState(false);
  const [saving, saveBusy] = useState(false);
  const [deleting, confirmDelete] = useState<GlobalMemoryEntry>();
  const editedElsewhere = editingMem?.id && contextHub &&
    !contextHub.globalMemories.some(m=>m.id===editingMem.id && m.updatedAt===editingMem.updatedAt);
  const [expandedFile, setExpandedFile] = useState<string | null>(null);

  const roverThread = threads.find((t) => t.id === "rover_main");
  const roverEvents = roverThread ? (threadEvents[roverThread.id] ?? []) : [];

  useEffect(() => {
    void refreshRoverOverview();
  }, [refreshRoverOverview]);

  useEffect(() => {
    if (tab === "context") void refreshContextHub();
  }, [tab, refreshContextHub, skillsRevision]);

  useEffect(() => {
    if (!roverThread || starting) return;
    const s = useWorkbenchStore.getState();
    if (s.roverOpen && s.activeThreadId !== roverThread.id) {
      useWorkbenchStore.setState({activeThreadId:roverThread.id});
      void s.loadThread(roverThread.id);
    }
  }, [roverThread?.id,starting]);

  useEffect(()=>{
    const focus=()=>setTab("chat");
    window.addEventListener("rover-show-decision",focus);
    return ()=>window.removeEventListener("rover-show-decision",focus);
  },[]);

  const startNewMemory = () => {
    setEditingMem({});
    setMemTitle("");
    setMemCat("preference");
    setMemContent("");
    setMemPinned(false);
    confirmDelete(undefined);
  };

  const editExistingMemory = (m: GlobalMemoryEntry) => {
    confirmDelete(undefined);
    setEditingMem(m);
    setMemTitle(m.title);
    setMemCat(m.category || "preference");
    setMemContent(m.content);
    setMemPinned(m.pinned);
  };

  const handleSaveMemory = async (copy = false) => {
    if (viewOnly || saving || !editingMem || !memTitle.trim() || !memContent.trim()) return;
    const entry = {
      title:memTitle.trim(), category:memCat, content:memContent.trim(),
      pinned:copy ? false : memPinned,
    };
    saveBusy(true);
    try {
      const saved = await upsertGlobalMemory(!copy && editingMem.id && editingMem.updatedAt
        ? {...entry,id:editingMem.id,expectedUpdatedAt:editingMem.updatedAt} : entry);
      if (saved) setEditingMem(null);
    } finally {
      saveBusy(false);
    }
  };

  const togglePin = async (m: GlobalMemoryEntry) => {
    if(saving || viewOnly)return;
    saveBusy(true);
    try {
      await upsertGlobalMemory({
        id:m.id, expectedUpdatedAt:m.updatedAt, title:m.title, category:m.category,
        content:m.content, pinned:!m.pinned,
      });
    } finally { saveBusy(false); }
  };

  const removeMemory = async (m: GlobalMemoryEntry) => {
    if(saving || viewOnly)return;
    saveBusy(true);
    try { await deleteGlobalMemory(m); }
    finally { saveBusy(false); confirmDelete(undefined); }
  };

  const openDiscoveredFile = (repoId: string, relPath: string) => {
    // Discovery reads the main checkout only. Never substitute another
    // branch or resolve the target again after an asynchronous Git refresh.
    const wt = worktrees.find(w => w.repoId === repoId && w.isMain);
    const state=useWorkbenchStore.getState();
    if (!wt) {
      state.showToast(zh ? "项目目录不可用。" : "Project directory unavailable.", "info");
      return;
    }
    void selectWorktree(wt.id);
    const current=useWorkbenchStore.getState();
    if(current.activeWorktreeId===wt.id && current.transport===state.transport && !current.roverOpen)
      openFileInEditor(relPath);
  };

  const insertSuggestion = (text: string) => {
    window.dispatchEvent(new CustomEvent("rover-compose", {
      cancelable:true, detail:{threadId:roverThread?.id,text},
    }));
  };

  const filteredGlobalMemories = useMemo(() => {
    const list = contextHub?.globalMemories ?? [];
    if (catFilter === "all") return list;
    return list.filter((m) => m.category === catFilter);
  }, [contextHub?.globalMemories, catFilter]);

  const inventory = useMemo(() => toolInventory(contextHub,zh), [contextHub,zh]);
  const skillCount=inventory.filter(s=>s.mode==="skill").length;

  const missingSources = contextHub?.unavailableMemories ?? [];
  const memoryCount = contextHub && !missingSources.length
    ? contextHub.globalMemories.length + contextHub.repoMemories.length
    : null;
  const totalContextItems =
    (contextHub?.globalMemories.length ?? 0) +
    (contextHub?.repoMemories.filter(m => !m.revision).length ?? 0) +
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
    <section aria-label="Rover" className="rover-hub chat-canvas flex min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {/* Unified Header Bar */}
      <header className="hub-head flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 sm:px-4">
        <div className="flex min-w-0 items-center gap-2">
          <ExpandSidebar />
          <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          <h2 className="shrink-0 text-[13px] font-semibold tracking-tight text-[var(--text-primary)]">
            Rover
          </h2>
          <span className="hidden min-w-0 truncate text-[11.5px] text-[var(--text-muted)] xl:inline">
            {zh ? "跨项目工作台" : "Across projects"}
          </span>
        </div>

        <div className="hub-switches flex shrink-0 items-center gap-1.5">
          <NeedsYouIndicator threadId={roverThread?.id} />
          <div
            role="tablist"
            aria-label={zh ? "Rover 视图" : "Rover views"}
            onKeyDown={event => {
              if(event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
              const key=event.key;
              if(!["ArrowLeft","ArrowRight","Home","End"].includes(key))return;
              event.preventDefault();
              event.stopPropagation();
              const tabs=event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
              const index=key==="Home"?0:key==="End"?1:tab==="chat"?1:0;
              tabs[index]?.focus();
              setTab(index===0?"chat":"context");
            }}
            className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-sidebar)] p-0.5 text-[11.5px]"
          >
            <Action
              type="button"
              role="tab"
              aria-selected={tab === "chat"}
              id="rover-view-chat"
              aria-controls="rover-view-panel"
              tabIndex={tab === "chat" ? 0 : -1}
              onClick={() => setTab("chat")}
              className={`rounded-md px-2.5 py-1 font-medium transition-colors ${
                tab === "chat"
                  ? "bg-[var(--bg-canvas)] text-[var(--text-primary)] shadow-xs"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              {zh ? "对话" : "Chat"}
            </Action>
            <Action
              type="button"
              role="tab"
              aria-selected={tab === "context"}
              id="rover-view-context"
              aria-controls="rover-view-panel"
              tabIndex={tab === "context" ? 0 : -1}
              onClick={() => setTab("context")}
              className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition-colors ${
                tab === "context"
                  ? "bg-[var(--bg-canvas)] text-[var(--text-primary)] shadow-xs"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              <span>{zh ? "上下文" : "Context Hub"}</span>
              {totalContextItems > 0 && (
                <span className="font-mono-num text-[10.5px] text-[var(--accent-sky)]">
                  {totalContextItems}
                </span>
              )}
            </Action>
          </div>
          <Action
            type="button"
            title={tab==="context" ? (zh ? "刷新工作台总览与上下文" : "Refresh overview & context") : (zh ? "刷新工作台总览" : "Refresh overview")}
            disabled={tab==="context" && loadingHub}
            onClick={() => {
              void refreshRoverOverview();
              if(tab==="context")void refreshContextHub();
            }}
            className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loadingHub ? "animate-spin" : ""}`} />
          </Action>
          <ResumePanel />
        </div>
      </header>

      {/* Live Workbench Context Strip */}
      <div className="hub-counts flex shrink-0 flex-wrap items-center gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-sidebar)]/60 px-3 py-1.5 text-[11px] sm:px-5">
        <span className="inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[var(--text-secondary)]">
          <FolderGit2 className="h-3 w-3 text-[var(--accent-sky)]" />
          <span className="font-mono-num">
            {overview?.repoCount ?? 0} {zh ? "项目" : overview?.repoCount === 1 ? "repo" : "repos"}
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
            {memoryCount === null
              ? (zh ? "记忆" : "Memory")
              : zh ? memoryCount + " 条记忆" : memoryCount + (memoryCount === 1 ? " memory" : " memories")}
          </span>
          {!missingSources.length && !!contextHub?.estimatedPinnedTokens && (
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
        <div id="rover-view-panel" role="tabpanel" aria-labelledby="rover-view-chat" className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {roverThread && !isEmptyTimelineState(roverThread, roverEvents) ? (
            <EventTimeline key={roverThread.id} thread={roverThread} />
          ) : (
            <div className="flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-5 py-6">
              <div className="hub-intro my-auto w-full space-y-5 text-center">
                <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-2xl border border-[var(--accent-sky)]/30 bg-[var(--accent-sky)]/10 text-[var(--accent-sky)]">
                  <Sparkles className="h-5 w-5" />
                </div>
                <div className="space-y-1.5">
                  <h3 className="text-[18px] font-semibold tracking-tight text-[var(--text-primary)]">
                    {zh
                      ? "跨项目工作，从这里开始"
                      : "Work across projects with Rover"}
                  </h3>
                  <p className="mx-auto max-w-xl text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
                    {zh
                      ? "询问项目进度、查阅约定或整理记忆。选择下方示例可以先编辑，再发送。"
                      : "Check progress, look up project conventions or organize memories. Choose a suggestion to edit before sending."}
                  </p>
                </div>
                <div className="hub-suggestions">
                  {starterPrompts.map((p) => (
                    <Action
                      key={p}
                      type="button"
                      disabled={viewOnly || starting}
                      onClick={() => insertSuggestion(p)}
                      className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3.5 py-2.5 text-left text-[12px] leading-snug text-[var(--text-primary)] transition-colors hover:border-[var(--accent-sky)]/40 hover:bg-[var(--bg-hover)] disabled:opacity-40"
                    >
                      {p}
                    </Action>
                  ))}
                </div>
              </div>
            </div>
          )}

          {(roverThread || !viewOnly) && (
            <div className="conversation-dock">
              {roverThread && !starting && <BottomInteractionDock key={roverThread.id} thread={roverThread} />}
              <BtwQuickAskCard key="rover_main:btw"
                thread={roverThread ?? {id:"rover_main",worktreeId:"wt_rover_main"}}
                starting={starting}
                onFirstAsk={roverThread ? undefined : q=>startSide.current?.(q)} />
              {roverThread && !starting ? (
                <Composer key={roverThread.id + ":composer"} thread={roverThread} />
              ) : !viewOnly && (
                <div className="compose-wrap relative px-3.5 pb-3 pt-1 sm:px-6">
                  <div className="mx-auto max-w-[760px]">
                    <RoverStart sending={starting} setSending={setStarting} startSide={startSide} />
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      ) : (
        /* Sub-tab 2: Unified Context Hub */
        <div id="rover-view-panel" role="tabpanel" aria-labelledby="rover-view-context"
          aria-busy={loadingHub} className="flex-1 overflow-y-auto px-4 py-4 sm:px-6">
          <div className="mx-auto max-w-4xl space-y-6">
            {failed && <div role="alert" className="hub-load-alert">
              <span>{contextHub
                ? zh ? "上下文刷新失败，仍显示上次加载的内容。" : "Refresh failed. Showing the last loaded context."
                : zh ? "上下文加载失败，请检查主机连接。" : "Could not load context. Check the host connection."}</span>
              <Action type="button" disabled={loadingHub} onClick={()=>void refreshContextHub()}>{zh?"重试":"Retry"}</Action>
            </div>}
            {!failed && missingSources.length > 0 && <div role="alert" className="hub-load-alert">
              <span>{zh ? "以下项目的记忆暂时无法读取，请检查目录和文件 " : "Could not load memory from "}
                {missingSources.join(zh ? "、" : ", ")}
              </span>
              <Action type="button" disabled={loadingHub} onClick={()=>void refreshContextHub()}>{zh?"重试":"Retry"}</Action>
            </div>}
            {!contextHub && !failed && <p className="py-6 text-center text-sm text-[var(--text-muted)]" role="status">{zh?"正在加载上下文…":"Loading context…"}</p>}
            {contextHub && <>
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
              <button type="button" className="hub-inventory-jump rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 text-left"
                disabled={!contextHub} aria-label={zh?"浏览技能与工具":"Browse skills and tools"}
                onClick={()=>{
                  const search=document.querySelector<HTMLInputElement>("#rover-tools input");
                  search?.closest("section")?.scrollIntoView({block:"start"});
                  search?.focus({preventScroll:true});
                }}>
                <span className="text-[11px] text-[var(--text-muted)]">
                  {zh ? "已发现技能 · 工具目录" : "Skills · Tool catalog"}
                </span>
                <span className="font-mono-num mt-1 block text-[18px] font-semibold text-[var(--text-primary)]">
                  {contextHub ? skillCount+" · "+(inventory.length-skillCount):"–"}
                </span>
              </button>
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
                <div className="text-[11px] text-[var(--text-muted)]">
                  {zh ? "置顶记忆总量" : "Pinned memory size"}
                </div>
                <div className="font-mono-num mt-1 text-[18px] font-semibold text-[var(--accent-sky)]">
                  {missingSources.length > 0 ? "–" : "~" + contextHub.estimatedPinnedTokens + " tok"}
                </div>
              </div>
            </div>

            {/* Section 1: Global Personal Memories */}
            <section className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <BookOpen className="h-4 w-4 text-[var(--accent-violet)]" />
                  <h3 className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                    {zh ? "全局个人记忆（置顶后可跨项目使用）" : "Personal memory · pin to use across projects"}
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
                      disabled={!!editingMem || saving}
                      onClick={startNewMemory}
                      className="inline-flex items-center gap-1 rounded-lg bg-[var(--btn-primary-bg)] px-2.5 py-1.5 text-[11.5px] font-semibold text-[var(--btn-primary-fg)]"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>{zh ? "新建全局记忆" : "New Memory"}</span>
                    </Action>
                  )}
                </div>
              </div>

              {editingMem && !viewOnly && (
                <fieldset disabled={saving} className="min-w-0 space-y-2.5 rounded-xl border border-[var(--accent-sky)]/45 bg-[var(--bg-surface)] p-3.5">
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
                        checked={!editedElsewhere && memPinned}
                        disabled={saving || !!editedElsewhere}
                        onChange={(e) => setMemPinned(e.target.checked)}
                      />
                      <span>
                        {zh
                          ? "跨项目置顶，每次最多带入 6 条全局记忆"
                          : "Pin across projects. Up to 6 pinned global memories per request."}
                      </span>
                    </label>
                    <div className="flex items-center gap-1.5">
                      <Action type="button" onClick={() => setEditingMem(null)}>
                        {zh ? "取消" : "Cancel"}
                      </Action>
                      <Action
                        type="button"
                        disabled={saving || !memTitle.trim() || !memContent.trim()}
                        onClick={() => void handleSaveMemory(!!editedElsewhere)}
                        className="inline-flex items-center gap-1 rounded-lg bg-[var(--btn-primary-bg)] px-3 py-1.5 text-[11.5px] font-semibold text-[var(--btn-primary-fg)] disabled:opacity-40"
                      >
                        <Save className="h-3.5 w-3.5" />
                        <span>{editedElsewhere
                          ? (zh ? "另存为新记忆" : "Save as a new memory")
                          : (zh ? "保存记忆" : "Save")}</span>
                      </Action>
                    </div>
                  </div>
                  {editedElsewhere && (
                    <p role="status" className="text-xs text-[var(--text-secondary)]">
                      {zh ? "原记忆已更改或删除。可另存为新记忆，默认不置顶。"
                        : "Original changed or deleted. Save a separate copy without pinning it."}
                    </p>
                  )}
                </fieldset>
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
                        disabled={viewOnly || saving || !!editingMem}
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
                      {!viewOnly && !editingMem && (
                        <div className="flex shrink-0 items-center gap-1">
                          <Action disabled={saving}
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
                            disabled={saving}
                            onClick={() => confirmDelete(m)}
                            className="rounded-md p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--accent-rose)]"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Action>
                        </div>
                      )}
                    </div>
                    {!viewOnly && deleting?.id===m.id && deleting.updatedAt===m.updatedAt && (
                      <div className="mt-2 flex flex-wrap items-center justify-end gap-2 text-xs">
                        <span>{zh ? "删除此记忆及其本地副本？" : "Delete this memory and its local copy?"}</span>
                        <Action disabled={saving} onClick={()=>confirmDelete(undefined)}>{zh ? "取消" : "Cancel"}</Action>
                        <Action disabled={saving} onClick={()=>void removeMemory(m)} className="text-[var(--accent-rose)]">
                          {zh ? "确认删除" : "Confirm deletion"}
                        </Action>
                      </div>
                    )}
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
                            aria-expanded={f.preview ? isOpen : undefined}
                            onClick={() => f.preview ? setExpandedFile(isOpen ? null : key) : openDiscoveredFile(f.repoId,f.path)}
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

            <ToolInventory items={inventory} partial={contextHub.skillInventoryPartial}
              legacy={!contextHub.toolCatalog} zh={zh}/>
            </> }
          </div>
        </div>
      )}
    </section>
  );
}
