import { openStarter } from "@/shortcuts/starter";
import { useShortcutHint } from "@/shortcuts/bindings";
import { SessionGroups } from "./SessionGroups";
import { GroupBatchAction } from "./GroupMenu";
import { distinctHost } from "@/store/groups.logic";
import { useGroups } from "@/store/groupDirectory";
import { ownerLookup, isDelegatedThread } from "../canvas/needsYou.logic";
import { FolderAction } from "../modals/Folders";
import { brandName } from "@/platform/workspaces";
import {Outlet} from "@/platform/Outlet";
import { features,hasGit } from "@/platform/workspaces";
import {SessionRow} from "../modals/SessionSettings";
import { createPortal } from "react-dom";
import { useAnchoredMenu } from "../ui/useAnchoredMenu";
import type { Thread, Worktree } from "@prism-rover/protocol";
import { Action } from "@/components/ui/Controls";
import { memo, useCallback, useLayoutEffect, useEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  ArchiveRestore,
  BarChart3,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Command,
  Copy,
  Download,
  Ellipsis,
  FolderGit2,
  FolderKanban,
  FolderMinus,
  FolderOpen,
  GitBranch,
  Laptop,
  ListChecks,
  Monitor,
  Moon,
  Network,
  PanelLeftClose,
  Pin,
  PinOff,
  Plus,
  Radio,
  RotateCcw,
  Search,
  Server,
  Settings,
  Sparkles,
  SquarePen,
  Sun,
  Trash2,
  X,
} from "lucide-react";
import { SidebarRequests } from "./SidebarRequests";
import { useNeedsYou } from "../canvas/useNeedsYou";
import { useV2Store } from "@/store/useV2Store";
import { editDesk } from "@/store/outbox";
import { BatchReceipts } from "./BatchReceipts";
import { prepareBatch, type BatchTarget, type BatchAction, type BatchResult } from "@/store/sessionBatch.logic";
import { submitBatch } from "@/store/sessionBatch";
import {
  EMPTY_ORDER_LIST,
  EMPTY_PIN_LIST,
  readKey,
  useSidebarPrefs,
} from "@/store/sidebarPrefs";
import { Modal } from "../ui/Modal";
import { PrismLogo } from "@/components/ui/PrismLogo";
import {
  NodeStatusDot,
  ProviderBadge,
  ThreadStatusDot,
} from "@/components/ui/Badges";
import { platform } from "@/platform";
import { ContextualSidebar } from "./ContextualSidebar";
import { SidebarFilterMenu } from "./SidebarFilterMenu";

import {
  buildSidebarViewModel,
  countActiveSidebarFilters,
  isThreadUnread,
} from "./sidebarFilter.logic";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";
import type { ThemePreference } from "@/theme/useTheme";

const SidebarThreadRow = memo(function SidebarThreadRow({
  thread,
  depth,
  selected,
  unread,
  pinned,
  autoPinned,
  subtitleText,
  showDiffStats,
  showProviderBadge,
  showUnreadDot,
  zh,
  multiSelectMode,
  checked,
  draggable,
  dropState,
  dragRepoId,
  onDragStart,
  onDragOver,
  onDragLeave,
  onDrop,
  onDragEnd,
  onSelect,
  onTogglePin,
}: {
  thread: Thread;
  depth: number;
  selected: boolean;
  unread: boolean;
  pinned: boolean;
  autoPinned?: boolean;
  subtitleText?: string;
  showDiffStats: boolean;
  showProviderBadge: boolean;
  showUnreadDot: boolean;
  zh: boolean;
  multiSelectMode?: boolean;
  checked?: boolean;
  draggable?: boolean;
  dropState?: "before" | "after" | null;
  dragRepoId?: string;
  onDragStart?: (e: React.DragEvent<HTMLDivElement>) => void;
  onDragOver?: (e: React.DragEvent<HTMLDivElement>) => void;
  onDragLeave?: (e: React.DragEvent<HTMLDivElement>) => void;
  onDrop?: (e: React.DragEvent<HTMLDivElement>) => void;
  onDragEnd?: () => void;
  onSelect: (threadId: string, alreadySelected: boolean, metaKey: boolean) => void;
  onTogglePin?: (threadId: string) => void;
}) {
  return (
    <div
      className={`side-thread-dnd ${dropState === "before" ? "is-drop-before" : dropState === "after" ? "is-drop-after" : ""}`}
      data-thread-id={thread.id}
      data-repo-id={dragRepoId}
      draggable={draggable}
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      onDragEnd={onDragEnd}
    >
    <SessionRow thread={thread}>
      <Action
        title={subtitleText ? `${thread.title} — ${subtitleText}` : thread.title}
        type="button"
        onClick={(e) => onSelect(thread.id, selected, e.metaKey || e.ctrlKey)}
        aria-current={selected}
        aria-pressed={multiSelectMode ? !!checked : undefined}
        className={`side-thread relative flex w-full items-center justify-between gap-1.5 rounded-md py-1 pr-2 text-left transition-colors ${
          depth > 0 ? "pl-5" : "pl-2"
        } ${
          multiSelectMode && checked
            ? "bg-[var(--accent-sky)]/12 font-medium text-[var(--text-primary)]"
            : selected
              ? "is-selected font-medium text-[var(--text-primary)]"
              : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        }`}
      >
        {depth > 0 && (
          <span
            aria-hidden="true"
            className="absolute top-0 bottom-0 left-3 w-px bg-[var(--border-subtle)]"
          />
        )}
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {multiSelectMode && (
            <span className="side-select-check shrink-0" aria-hidden="true">
              {checked && <Check size={11} strokeWidth={3} />}
            </span>
          )}
          <ThreadStatusDot status={thread.status} size="xs" />
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 items-center gap-1">
              <span className="truncate text-[12px]">{thread.title}</span>
              {pinned && (
                <Pin
                  size={10.5}
                  aria-label={zh ? "已置顶" : "Pinned"}
                  className="shrink-0 text-[var(--accent-sky)] opacity-80"
                />
              )}
              {!pinned && autoPinned && (
                <Sparkles
                  size={10}
                  aria-label={zh ? "自动置顶" : "Auto-pinned"}
                  className="shrink-0 text-[var(--accent-amber)] opacity-85"
                />
              )}
              {showUnreadDot && unread && (
                <span
                  aria-label={zh ? "未读" : "Unread"}
                  className="side-unread-dot shrink-0"
                />
              )}
            </div>
            {subtitleText && (
              <div className="font-mono-num truncate text-[10px] text-[var(--text-muted)]">
                {subtitleText}
              </div>
            )}
          </div>
        </div>
        <div className="side-thread-meta flex shrink-0 items-center gap-1">
          {showDiffStats && (thread.additions > 0 || thread.deletions > 0) && (
            <span className="font-mono-num text-[10px] text-[var(--text-muted)]">
              <span className="text-[var(--accent-emerald)]">+{thread.additions}</span>{" "}
              <span className="text-[var(--accent-rose)]">−{thread.deletions}</span>
            </span>
          )}
          {showProviderBadge && <ProviderBadge provider={thread.provider} />}
        </div>
      </Action>
      {onTogglePin && (
        <Action
          type="button"
          className={`side-pin-btn ${pinned ? "is-pinned" : ""}`}
          title={
            pinned
              ? zh
                ? "取消置顶会话"
                : "Unpin thread"
              : zh
                ? "置顶会话"
                : "Pin thread"
          }
          aria-label={
            pinned
              ? zh
                ? "取消置顶会话"
                : "Unpin thread"
              : zh
                ? "置顶会话"
                : "Pin thread"
          }
          aria-pressed={pinned}
          onClick={(e) => {
            e.stopPropagation();
            onTogglePin(thread.id);
          }}
        >
          {pinned ? <PinOff size={12} /> : <Pin size={12} />}
        </Action>
      )}
    </SessionRow>
    </div>
  );
});

export function SidebarContent({
  onNavigate,
  mobileDrawer = false,
}: {
  onNavigate?: () => void;
  mobileDrawer?: boolean;
}) {
  const t = useT();
  const locale = useWorkbenchStore((s) => s.locale);
  const zh = locale === "zh";
  const nodes = useWorkbenchStore((s) => s.nodes);
  const activeNodeId = useWorkbenchStore((s) => s.activeNodeId);
  const selectNode = useWorkbenchStore((s) => s.selectNode);
  const repos = useWorkbenchStore((s) => s.repos);
  const archived = useWorkbenchStore((s) => s.archivedProjects);
  const hiddenThreads = useWorkbenchStore((s) => s.hiddenThreads);
  const sshTargets = useWorkbenchStore((s) => s.sshTargets);
  const [showArchive, expand] = useState(false);
  const [pinnedOpen, setPinnedOpen] = useState(true);
  const worktrees = useWorkbenchStore((s) => s.worktrees);
  const threads = useWorkbenchStore((s) => s.threads);
  const activeWorktreeId = useWorkbenchStore((s) => s.activeWorktreeId);
  const activeThreadId = useWorkbenchStore((s) => s.activeThreadId);

  const groupBy = useSidebarPrefs((s) => s.groupBy);
  const sortBy = useSidebarPrefs((s) => s.sortBy);
  const archivedOnly = useSidebarPrefs((s) => s.archivedOnly);
  const statusFilter = useSidebarPrefs((s) => s.statusFilter);
  const providerFilter = useSidebarPrefs((s) => s.providerFilter);
  const unreadOnly = useSidebarPrefs((s) => s.unreadOnly);
  const subtitleMode = useSidebarPrefs((s) => s.subtitle);
  const showDiffStats = useSidebarPrefs((s) => s.showDiffStats);
  const showProviderBadge = useSidebarPrefs((s) => s.showProviderBadge);
  const showUnreadDot = useSidebarPrefs((s) => s.showUnreadDot);
  const autoPin = useSidebarPrefs((s) => s.autoPin);
  const pinnedRepoIds = useSidebarPrefs(
    (s) => s.pinnedRepoIdsByHost[activeNodeId || "local"] ?? EMPTY_PIN_LIST,
  );
  const pinnedThreadIds = useSidebarPrefs(
    (s) => s.pinnedThreadIdsByHost[activeNodeId || "local"] ?? EMPTY_PIN_LIST,
  );
  const manualRepoOrder = useSidebarPrefs(
    (s) => s.manualRepoOrderByHost[activeNodeId || "local"] ?? EMPTY_ORDER_LIST,
  );
  const manualThreadOrder = useSidebarPrefs(
    (s) => s.manualThreadOrderByHost[activeNodeId || "local"] ?? EMPTY_ORDER_LIST,
  );
  const readAtByHostThread = useSidebarPrefs((s) => s.readAtByHostThread);
  const togglePinRepo = useSidebarPrefs((s) => s.togglePinRepo);
  const togglePinThread = useSidebarPrefs((s) => s.togglePinThread);
  const setBatchPinThreads = useSidebarPrefs((s) => s.setBatchPinThreads);
  const reorderRepo = useSidebarPrefs((s) => s.reorderRepo);
  const reorderThread = useSidebarPrefs((s) => s.reorderThread);
  const markThreadRead = useSidebarPrefs((s) => s.markThreadRead);
  const resetFilters = useSidebarPrefs((s) => s.resetFilters);
  const selectThread = useWorkbenchStore((s) => s.selectThread);
  const selectWorktree = useWorkbenchStore((s) => s.selectWorktree);
  const setModal = useWorkbenchStore((s) => s.setModal);
  const openSettings = useWorkbenchStore((s) => s.openSettings);
  const setSidebarCollapsed = useWorkbenchStore((s) => s.setSidebarCollapsed);
  const setOnboardingDismissed = useWorkbenchStore(
    (s) => s.setOnboardingDismissed,
  );
  const themePreference = useWorkbenchStore((s) => s.themePreference);
  const setThemePreference = useWorkbenchStore((s) => s.setThemePreference);
  const remoteControlEnabled = useWorkbenchStore((s) => s.remoteControlEnabled);
  const remoteControlBusy = useWorkbenchStore((s) => s.remoteControlBusy);
  const toggleRemoteControl = useWorkbenchStore((s) => s.toggleRemoteControl);
  const localEnv = useWorkbenchStore((s) => s.localEnv);

  const viewOnly = useWorkbenchStore((s) => s.access === "view");
  const desk = useWorkbenchStore((s) => s.desk);
  const workspaceView = useWorkbenchStore((s) => s.workspaceView);
  const roverOpen = useWorkbenchStore((s) => s.roverOpen);
  const setWorkspaceView = useWorkbenchStore((s) => s.setWorkspaceView);
  const pendingRequests = useNeedsYou();
  const automationTriggers = useV2Store((s) => s.automationTriggers);
  const bots = useV2Store((s) => s.bots);
  const [hostMenuOpen, setHostMenuOpen] = useState(false);
  const [sidebarQuery, setSidebarQuery] = useState("");
  const [multiSelectMode, setMultiSelectMode] = useState(false);
  const [selectedThreadIds, setSelectedThreadIds] = useState<string[]>([]);
  const [batchTrash, setBatchTrash] = useState<BatchTarget[]>();
  const [batchResults, setBatchResults] = useState<BatchResult[]>([]);
  const [batchBusy, setBatchBusy] = useState(false);
  const [dragRepoId, setDragRepoId] = useState<string | null>(null);
  const [dropRepoTarget, setDropRepoTarget] = useState<{ id: string; pos: "before" | "after" } | null>(null);
  const [dragThread, setDragThread] = useState<{ id: string; repoId: string } | null>(null);
  const [dropThreadTarget, setDropThreadTarget] = useState<{ id: string; pos: "before" | "after" } | null>(null);

  const needsYouThreadIds = useMemo(() => {
    const set = new Set(pendingRequests.map(entry => entry.owner));
    const owner = ownerLookup(threads);
    for (const th of threads) if (th.status === "blocked") set.add(owner(th.id));
    return set;
  }, [pendingRequests, threads]);
  const totalAutomations =
    bots.length + (desk?.jobs?.length ?? 0) + automationTriggers.length;

  const hostMenu = useRef<HTMLDivElement>(null);
  const hostButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!hostMenuOpen) return;
    const dismiss = (event: Event) => {
      if (!hostMenu.current?.contains(event.target as Node))
        setHostMenuOpen(false);
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("focusin", dismiss);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("focusin", dismiss);
    };
  }, [hostMenuOpen]);

  const activeNode = nodes.find((n) => n.id === activeNodeId);
  // The host switcher must also disambiguate devices without group access.
  const hostLabels = useMemo(() => {
    const hosts = nodes.map(n => ({ nodeId: n.id, name: n.name }));
    return new Map(hosts.map(h => [h.nodeId, distinctHost(h.nodeId, hosts)]));
  }, [nodes]);
  const hostLabel = (activeNode && hostLabels.get(activeNode.id)) ||
    (zh ? "未连接" : "Disconnected");
  const mayImportHistory = useWorkbenchStore((s) => s.canManageAgents && s.access==="control");
  const supportsLocal = localEnv
    ? localEnv.supportsLocal
    : !platform.isMobileOS;

  const cycleTheme = () => {
    const order: ThemePreference[] = ["system", "light", "dark"];
    const idx = order.indexOf(themePreference);
    setThemePreference(order[(idx + 1) % order.length]);
  };

  const ThemeIcon =
    themePreference === "light"
      ? Sun
      : themePreference === "dark"
        ? Moon
        : Monitor;
  const themeLabel =
    themePreference === "light"
      ? t("settings.theme.light")
      : themePreference === "dark"
        ? t("settings.theme.dark")
        : t("settings.theme.system");

  const toggleSelectedThread = useCallback((threadId: string) => {
    if(batchBusy)return;
    setSelectedThreadIds((prev) =>
      prev.includes(threadId) ? prev.filter((id) => id !== threadId) : [...prev, threadId],
    );
  }, [batchBusy]);

  const handleSelectThread = useCallback(
    (threadId: string, alreadySelected: boolean, metaKey = false) => {
      if (metaKey) {
        setMultiSelectMode(true);
        toggleSelectedThread(threadId);
        return;
      }
      if (multiSelectMode) {
        toggleSelectedThread(threadId);
        return;
      }
      markThreadRead(activeNodeId, threadId);
      if (!mobileDrawer && alreadySelected && !roverOpen && workspaceView === "chat") {
        // Even an auto-selected session represents explicit navigation when
        // focused. Pin this host before another connection can finish booting.
        if (activeNodeId) void selectNode(activeNodeId);
        window.dispatchEvent(new Event("rover-focus-composer"));
      } else {
        void selectThread(threadId);
      }
      onNavigate?.();
    },
    [selectThread, selectNode, workspaceView, roverOpen, onNavigate, mobileDrawer, markThreadRead, activeNodeId, multiSelectMode, toggleSelectedThread],
  );

  const activeThreadObj = threads.find((th) => th.id === activeThreadId);
  useEffect(() => {
    if (workspaceView === "chat" && activeThreadId) {
      markThreadRead(activeNodeId, activeThreadId, activeThreadObj?.updatedAt);
    }
  }, [
    workspaceView,
    activeNodeId,
    activeThreadId,
    activeThreadObj?.updatedAt,
    markThreadRead,
  ]);

  const commandsKey = useShortcutHint("commands");
  const settingsKey = useShortcutHint("settings");

  const unreadThreadIds = useMemo(() => {
    const set = new Set<string>();
    for (const th of threads) {
      const readAt = readAtByHostThread[readKey(activeNodeId, th.id)];
      if (isThreadUnread(th, readAt, workspaceView === "chat" ? activeThreadId : null)) {
        set.add(th.id);
      }
    }
    return set;
  }, [threads, readAtByHostThread, activeNodeId, workspaceView, activeThreadId]);

  const allGroupHosts=useGroups(s=>s.hosts);
  const groupHost=useGroups(s=>s.hosts.find(h=>h.nodeId===activeNodeId));
  const [showGrouped,setShowGrouped]=useState(false);
  const filterMode=statusFilter!=="all"||(providerFilter&&providerFilter!=="all")||unreadOnly;
  const grouped=useMemo(()=>new Set(showGrouped||filterMode?[]:
    groupHost?.directory.members.filter(m=>m.active&&m.groupId).map(m=>m.threadId)),[groupHost,showGrouped,filterMode]);
  const sidebarView = useMemo(
    () =>
      buildSidebarViewModel({
        repos,
        archivedRepos: archived,
        worktrees,
        threads: threads.filter(t => !isDelegatedThread(t) && !grouped.has(t.id)),
        hiddenThreads,
        query: sidebarQuery,
        options: {
          groupBy,
          sortBy,
          archivedOnly,
          statusFilter,
          providerFilter,
          unreadOnly,
          autoPin,
        },
        pinnedRepoIds,
        pinnedThreadIds,
        manualRepoOrder,
        manualThreadOrder,
        needsYouThreadIds,
        unreadThreadIds,
        environmentLabel: (targetId) => {
          if (!targetId || targetId === "local") {
            return zh ? "本机环境 (Local)" : "Local";
          }
          const ssh = sshTargets.find((t) => t.id === targetId || t.host === targetId);
          return ssh?.name || ssh?.host || targetId;
        },
        statusLabel: (key) =>
          zh
            ? key === "needs_you"
              ? "需要你处理"
              : key === "working"
                ? "运行中"
                : key === "error"
                  ? "异常"
                  : "空闲"
            : key === "needs_you"
              ? "Needs you"
              : key === "working"
                ? "Working"
                : key === "error"
                  ? "Error"
                  : "Idle",
      }),
    [
      repos,
      archived,
      worktrees,
      threads,
      hiddenThreads,
      grouped,
      sidebarQuery,
      groupBy,
      sortBy,
      archivedOnly,
      statusFilter,
      providerFilter,
      unreadOnly,
      autoPin,
      pinnedRepoIds,
      pinnedThreadIds,
      manualRepoOrder,
      manualThreadOrder,
      needsYouThreadIds,
      unreadThreadIds,
      sshTargets,
      zh,
    ],
  );

  const activeFiltersCount = countActiveSidebarFilters({
    statusFilter,
    providerFilter,
    unreadOnly,
    archivedOnly,
  });

  const wtById = useMemo(
    () => new Map(worktrees.map((w) => [w.id, w])),
    [worktrees],
  );
  const repoById = useMemo(() => new Map(repos.map((r) => [r.id, r])), [repos]);
  const pinnedThreadSet = useMemo(() => new Set(pinnedThreadIds), [pinnedThreadIds]);
  const selectedThreadSet = useMemo(() => new Set(selectedThreadIds), [selectedThreadIds]);
  const canDragReorder =
    sortBy === "manual" &&
    (groupBy === "project" || groupBy === "repo") &&
    !multiSelectMode &&
    !archivedOnly;
  const repoThreadIdsRef = useRef<Map<string, string[]>>(new Map());
  const dragThreadRef = useRef(dragThread);
  dragThreadRef.current = dragThread;

  const handleThreadDragStart = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      if (!canDragReorder) return;
      const tid = e.currentTarget.dataset.threadId;
      const rid = e.currentTarget.dataset.repoId;
      if (!tid || !rid) return;
      e.stopPropagation();
      setDragThread({ id: tid, repoId: rid });
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/x-prover-thread", tid);
    },
    [canDragReorder],
  );

  const handleThreadDragOver = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      const dragged = dragThreadRef.current;
      const tid = e.currentTarget.dataset.threadId;
      const rid = e.currentTarget.dataset.repoId;
      if (!canDragReorder || !dragged || !tid || !rid || dragged.repoId !== rid || dragged.id === tid) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      const rect = e.currentTarget.getBoundingClientRect();
      const pos = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
      setDropThreadTarget((prev) =>
        prev?.id === tid && prev.pos === pos ? prev : { id: tid, pos },
      );
    },
    [canDragReorder],
  );

  const handleThreadDragLeave = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    const tid = e.currentTarget.dataset.threadId;
    if (!tid) return;
    setDropThreadTarget((prev) => (prev?.id === tid ? null : prev));
  }, []);

  const handleThreadDrop = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      const dragged = dragThreadRef.current;
      const tid = e.currentTarget.dataset.threadId;
      const rid = e.currentTarget.dataset.repoId;
      if (!canDragReorder || !dragged || !tid || !rid || dragged.repoId !== rid || dragged.id === tid) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      const groupIds = repoThreadIdsRef.current.get(rid) ?? [];
      reorderThread(activeNodeId, dragged.id, tid, groupIds);
      setDragThread(null);
      setDropThreadTarget(null);
    },
    [canDragReorder, activeNodeId, reorderThread],
  );

  const handleThreadDragEnd = useCallback(() => {
    setDragThread(null);
    setDropThreadTarget(null);
  }, []);

  const groupContainer=useRef<HTMLDivElement>(null);
  const visibleThreadIds = useMemo(
    () =>
      Array.from(
        new Set([
          ...sidebarView.pinnedThreads.map((x) => x.thread.id),
          ...sidebarView.sections.flatMap((sec) => sec.threads.map((th) => th.id)),
        ]),
      ),
    [sidebarView],
  );
  const allSelectedPinned =
    selectedThreadIds.length > 0 &&
    selectedThreadIds.every((id) => pinnedThreadSet.has(id));

  const exitMultiSelect = () => {
    setBatchResults([]);
    setMultiSelectMode(false);
    setSelectedThreadIds([]);
  };

  // A selection is local to one rendered host. Never re-read the current
  // host for the remaining mutations after awaiting another device.
  const selectedRoute=useWorkbenchStore(s=>s.transport);
  useLayoutEffect(()=>{
    setSelectedThreadIds([]);
    setMultiSelectMode(false);
    setBatchTrash(undefined);
    setBatchResults([]);
    setBatchBusy(false);
    setDragThread(null);
    setDropThreadTarget(null);
  },[selectedRoute]);

  const unfinished=batchResults.filter(r=>r.outcome!=="accepted");
  const retry=unfinished.length>0 && unfinished.length===selectedThreadIds.length &&
    unfinished.every(row=>selectedThreadSet.has(row.threadId)) ? unfinished[0].action : undefined;
  const prepare=(action:BatchAction)=>prepareBatch(action,selectedThreadIds,threads,desk,batchResults,
    ()=>"batch_"+crypto.randomUUID());
  const applyBatch=async(targets:BatchTarget[])=>{
    if (!targets.length||batchBusy||viewOnly)return;
    const route=selectedRoute;
    const live=()=>useWorkbenchStore.getState().transport===route;
    setBatchBusy(true);
    try{
      const results=await submitBatch(route,targets,batchResults);
      if(!live())return;
      const failures=results.filter(row=>row.outcome!=="accepted");
      const count=results.length-failures.length;
      if(failures.length){
        setSelectedThreadIds(failures.map(row=>row.threadId));
        setBatchResults(results);
        if(failures.every(row=>row.outcome==="blocked")){
          useWorkbenchStore.getState().showToast(zh?
            "已处理 "+count+" 项，"+failures.length+" 项未完成，已保留选择":
            count+" succeeded. "+failures.length+" failed and remain selected.","error");
        }
      }else{
        useWorkbenchStore.getState().showToast(targets[0].action==="archive"
          ?zh?"已接受 "+count+" 项归档请求":"Archive requested for "+count+" session(s)"
          :zh?"已移入回收站 "+count+" 项":"Moved "+count+" session(s) to trash","success");
        exitMultiSelect();
      }
    } finally {
      if(live()){setBatchBusy(false);setBatchTrash(undefined);}
    }
  };
  const handleTogglePinThread = useCallback(
    (tid: string) => togglePinThread(activeNodeId, tid),
    [togglePinThread, activeNodeId],
  );

  const subtitleForThread = useCallback(
    (th: Thread): string | undefined => {
      const wt = wtById.get(th.worktreeId);
      const repo = repoById.get(wt?.repoId ?? th.repoId);
      if (subtitleMode === "branch") {
        return wt?.branch || repo?.name || undefined;
      }
      if (subtitleMode === "model") {
        return th.model || th.provider || undefined;
      }
      if (subtitleMode === "path") {
        return wt?.path || repo?.path || undefined;
      }
      if (groupBy === "environment" || groupBy === "status" || groupBy === "none") {
        return [repo?.name, wt?.branch].filter(Boolean).join(" · ") || undefined;
      }
      if (groupBy === "repo" && wt?.branch) {
        return wt.branch;
      }
      return undefined;
    },
    [subtitleMode, groupBy, wtById, repoById],
  );

  const primaryWorktree =
    worktrees.find((w) => w.id === activeWorktreeId) ??
    worktrees.find((w) => w.isMain) ??
    worktrees[0];

  return (
    <aside className="rover-side flex h-full flex-col bg-[var(--bg-sidebar)] text-[var(--text-primary)] select-none">
      <nav
        aria-label={zh ? "应用主栏" : "Application rail"}
        className="flex min-h-0 flex-1 flex-col"
      >
        {/* Top Brand + Inline Host Pill + Collapse Header (40px aligned with canvas) */}
        <div className="wb-brand">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            {mobileDrawer ? (
              <span className="inline-flex shrink-0 items-center gap-2 font-medium">
                <Monitor size={16} />{zh ? "当前主机" : "Host"}
              </span>
            ) : (
              <>
                <PrismLogo size={17} />
                <span className="side-brand-name truncate text-[13px] font-semibold tracking-tight text-[var(--text-primary)]">
                  {brandName}
                </span>
              </>
            )}
            {features.remoteAccess && (
              <div
                className="side-host-switch min-w-0"
                ref={hostMenu}
                onKeyDown={(e) => {
                  if (!hostMenuOpen || e.key !== "Escape") return;
                  e.preventDefault();
                  setHostMenuOpen(false);
                  hostButton.current?.focus();
                }}
              >
                <Action
                  type="button"
                  ref={hostButton}
                  aria-expanded={hostMenuOpen}
                  title={hostLabel}
                  onClick={() => setHostMenuOpen((v) => !v)}
                  className="side-host-pill prism-focus inline-flex max-w-[96px] items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 px-1.5 text-[11px] font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  {activeNode ? (
                    <NodeStatusDot status={activeNode.status} />
                  ) : (
                    <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--text-muted)]" />
                  )}
                  <span className="truncate">
                    {hostLabel}
                  </span>
                  <ChevronDown className="h-3 w-3 shrink-0 opacity-70" />
                </Action>

                {hostMenuOpen && (
                  <div className="side-host-menu absolute top-full z-40 mt-1 max-h-[55dvh] overflow-y-auto rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1 shadow-xl">
                    <div className="px-2 py-1 text-[10.5px] font-medium text-[var(--text-muted)]">
                      {t("sidebar.nodes")}
                    </div>
                    {nodes.length === 0 ? (
                      <div className="flex items-center gap-2 rounded-md px-2 py-1.5 text-[12px] text-[var(--text-secondary)]">
                        <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent-emerald)]" />
                        <span>{t("sidebar.localHost")}</span>
                      </div>
                    ) : (
                      nodes.map((node) => {
                        const active = node.id === activeNode?.id;
                        return (
                          <Action
                            key={node.id}
                            aria-pressed={active}
                            type="button"
                            onClick={() => {
                              selectNode(node.id);
                              setHostMenuOpen(false);
                              onNavigate?.();
                            }}
                            className={`flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-[12px] transition-colors ${
                              active
                                ? "bg-[var(--bg-elevated)] font-medium text-[var(--text-primary)]"
                                : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                            }`}
                          >
                            <span className="flex min-w-0 items-center gap-1.5">
                              <NodeStatusDot status={node.status} />
                              <span className="min-w-0 [overflow-wrap:anywhere]">{hostLabels.get(node.id)}</span>
                            </span>
                            {node.rttMs !== undefined && (
                              <span className="font-mono-num shrink-0 text-[10px] text-[var(--text-muted)]">
                                {node.rttMs}ms
                              </span>
                            )}
                          </Action>
                        );
                      })
                    )}
                    <div className="my-1 border-t border-[var(--border-subtle)]" />
                    <Action
                      type="button"
                      onClick={() => {
                        setHostMenuOpen(false);
                        onNavigate?.();
                        setModal("addNodeOpen", true);
                      }}
                      className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>{t("sidebar.addNode")}</span>
                    </Action>
                    <Action
                      type="button"
                      onClick={() => {
                        setHostMenuOpen(false);
                        onNavigate?.();
                        setModal("nodeManagerOpen", true);
                      }}
                      className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <Server className="h-3.5 w-3.5" />
                      <span>{t("top.nodes")}</span>
                    </Action>
                  </div>
                )}
              </div>
            )}
          </div>
          {!mobileDrawer && (
            <Action
              type="button"
              onClick={() => setSidebarCollapsed(true)}
              title={t("top.toggleSidebar")}
              aria-label={t("top.toggleSidebar")}
              className="prism-focus hidden h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] md:flex"
            >
              <PanelLeftClose className="h-3.5 w-3.5" />
            </Action>
          )}
        </div>

        {/* Integrated t3code-style Inline Search + Quick Palette + New Thread Row */}
        <div className="side-search-row">
          <div className="side-search-box">
            <Search size={12.5} className="shrink-0 text-[var(--text-muted)]" />
            <input
              type="text"
              value={sidebarQuery}
              onChange={(e) => setSidebarQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  if (sidebarQuery) {
                    e.preventDefault();
                    setSidebarQuery("");
                  } else {
                    e.currentTarget.blur();
                  }
                } else if (e.key === "Enter" && sidebarQuery.trim()) {
                  const firstMatch =
                    sidebarView.pinnedThreads[0]?.thread ??
                    sidebarView.sections.flatMap((g) => g.threads)[0];
                  if (firstMatch) {
                    e.preventDefault();
                    handleSelectThread(firstMatch.id, firstMatch.id === activeThreadId);
                  }
                }
              }}
              aria-label={zh ? "筛选项目或会话" : "Filter projects or threads"}
              placeholder={zh ? "搜索…" : "Search…"}
              autoComplete="off"
              spellCheck={false}
              className="side-search-input"
            />
            {sidebarQuery ? (
              <button
                type="button"
                aria-label={zh ? "清除筛选" : "Clear filter"}
                onClick={() => setSidebarQuery("")}
                className="side-search-clear"
              >
                <X size={12} />
              </button>
            ) : (
              <button
                type="button"
                onClick={() => { onNavigate?.(); setModal("cmdKOpen", true); }}
                title={`${t("modal.cmdk.title")}${commandsKey ? " ("+commandsKey+")" : ""}`}
                aria-label={t("modal.cmdk.title")}
                className="side-search-kbd"
              >
                {mobileDrawer ? <Command size={16} /> : commandsKey || "…"}
              </button>
            )}
          </div>
          {!viewOnly && primaryWorktree && (
            <Action
              type="button"
              title={t("sidebar.newThread")}
              aria-label={t("sidebar.newThread")}
              onClick={() => {
                openStarter(primaryWorktree.id);
                onNavigate?.();
              }}
              className="side-new-top prism-focus"
            >
              <SquarePen size={13.5} />
            </Action>
          )}
        </div>

        {/* Sleek Single-Row 4-Zone Segmented Workspace Switcher */}
        <div className="side-mode-wrap">
          <div className="side-mode-tabs">
            {(
              [
                {
                  id: "chat" as const,
                  icon: FolderKanban,
                  aria: zh ? "工作台与会话" : "Chats",
                  short: zh ? "工作台" : "Chats",
                  testId: "nav-chats",
                },
                {
                  id: "automations" as const,
                  icon: Clock,
                  aria: zh ? "自动化（Bots / 定时 / 工作流）" : "Automations",
                  short: zh ? "自动化" : "Auto",
                  count: totalAutomations,
                  testId: "nav-automations",
                },
                {
                  id: "swarm" as const,
                  icon: Network,
                  aria: zh ? "多框架蜂群" : "Swarm",
                  short: zh ? "蜂群" : "Swarm",
                  testId: "nav-swarm",
                },
                {
                  id: "usage" as const,
                  icon: BarChart3,
                  aria: zh ? "总用量" : "Total Usage",
                  short: zh ? "总用量" : "Usage",
                  testId: "nav-usage",
                },
              ] as Array<{
                id: "chat" | "automations" | "swarm" | "usage";
                icon: typeof Sparkles;
                aria: string;
                short: string;
                count?: number;
                testId?: string;
              }>
            ).map((item) => {
              const Icon = item.icon;
              const active = !roverOpen && workspaceView === item.id;
              return (
                <Action
                  key={item.id}
                  type="button"
                  data-testid={item.testId}
                  aria-label={item.aria}
                  title={item.count ? `${item.aria} (${item.count})` : item.aria}
                  aria-current={active ? "page" : undefined}
                  onClick={() => {
                    setWorkspaceView(item.id);
                    onNavigate?.();
                  }}
                  className={`side-mode-btn prism-focus ${active ? "is-active" : ""}`}
                >
                  <Icon size={12} className="shrink-0" />
                  <span aria-hidden="true" className="truncate">
                    {item.short}
                  </span>
                </Action>
              );
            })}
          </div>
        </div>

        <Outlet at="activity" />
        <Outlet at="sidebar" />

        {/* Needs You Triage Banner */}
        <SidebarRequests entries={pendingRequests} onNavigate={onNavigate} />

        {workspaceView !== "chat" ? (
          <ContextualSidebar onNavigate={onNavigate} />
        ) : (
          <>
        {/* Pinned Rover Chief-of-Staff & Global Context Hub Entry */}
        <div className="px-2 pb-1">
          <Action
            type="button"
            data-testid="nav-rover"
            aria-current={roverOpen ? "page" : undefined}
            onClick={() => {
              setWorkspaceView("rover");
              onNavigate?.();
            }}
            className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] transition-colors ${
              roverOpen
                ? "bg-[var(--bg-surface)] font-medium text-[var(--text-primary)] shadow-xs ring-1 ring-[var(--border-subtle)]"
                : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <Sparkles
                size={13}
                className={
                  roverOpen
                    ? "shrink-0 text-[var(--accent-sky)]"
                    : "shrink-0 text-[var(--accent-violet)]"
                }
              />
              <span className="truncate">
                {zh ? "Rover 总控与全局记忆" : "Rover & Context Hub"}
              </span>
            </span>
          </Action>
        </div>

        {/* Projects Section Header */}
        <div className="side-projects">
          <span>
            {archivedOnly
              ? zh
                ? "已归档"
                : "Archived"
              : zh
                ? allGroupHosts.some(h=>h.directory.groups.length)?"会话与项目":"项目"
              : allGroupHosts.some(h=>h.directory.groups.length)?"Sessions & projects":"Projects"}
          </span>
          <SidebarFilterMenu />
          {!viewOnly && !archivedOnly && repos.length > 0 && (
            <Action
              type="button"
              className={`side-multi-toggle ${multiSelectMode ? "is-active" : ""}`}
              title={zh ? "批量多选会话" : "Select multiple threads"}
              aria-label={zh ? "批量选择" : "Select multiple"}
              disabled={batchBusy}
              aria-pressed={multiSelectMode}
              onClick={() => {
                if (multiSelectMode) exitMultiSelect();
                else setMultiSelectMode(true);
              }}
            >
              <ListChecks size={13.5} />
            </Action>
          )}
          {!viewOnly && repos.length > 0 && (
            <>
              {features.worktree && worktrees.some(hasGit) && (
                <Action
                  title={t("sidebar.newWorktree")}
                  onClick={() => {
                    setModal("newWorktreeOpen", true);
                    onNavigate?.();
                  }}
                >
                  <GitBranch size={13.5} />
                </Action>
              )}
              {supportsLocal && mayImportHistory && (
                <Action
                  title={
                    zh
                      ? "导入本机 Codex / Claude CLI 历史会话"
                      : "Adopt local Codex / Claude CLI session"
                  }
                  aria-label={
                    zh ? "导入本机 CLI 会话" : "Adopt local CLI session"
                  }
                  onClick={() => {
                    setModal("adoptOpen", true);
                    onNavigate?.();
                  }}
                >
                  <Download size={13.5} />
                </Action>
              )}
              {supportsLocal && (
                <Action
                  title={t("sidebar.openRepo")}
                  onClick={() => {
                    setOnboardingDismissed(false);
                    onNavigate?.();
                  }}
                >
                  <FolderGit2 size={14} />
                </Action>
              )}
            </>
          )}
        </div>

        {/* Active Filter Indicator Strip */}
        {activeFiltersCount > 0 && (
          <div className="mx-2 mb-1 flex items-center justify-between gap-1.5 rounded-md border border-[var(--accent-sky)]/30 bg-[var(--accent-sky)]/8 px-2 py-1 text-[10.5px] text-[var(--accent-sky)]">
            <span className="truncate">
              {archivedOnly
                ? zh
                  ? "仅查看已归档项目与会话"
                  : "Showing archived only"
                : zh
                  ? `已启用 ${activeFiltersCount} 项筛选`
                  : `${activeFiltersCount} filter${activeFiltersCount > 1 ? "s" : ""} active`}
            </span>
            <button
              type="button"
              onClick={resetFilters}
              className="shrink-0 rounded px-1 py-px text-[10px] font-medium hover:bg-[var(--accent-sky)]/15"
            >
              {zh ? "重置" : "Reset"}
            </button>
          </div>
        )}

        {/* Dense t3code/Orca-Style Projects, Pinned & Grouped Threads Tree */}
        <div className="side-projects-list min-h-0 flex-1 overflow-y-auto px-2 pb-2" ref={groupContainer}>
          {!archivedOnly&&!filterMode&&<SessionGroups query={sidebarQuery} showAll={showGrouped} toggle={()=>setShowGrouped(!showGrouped)}
            batch={multiSelectMode} selected={selectedThreadSet} choose={handleSelectThread} onNavigate={onNavigate}/>}
          {archivedOnly ? (
            <div className="space-y-3 py-1">
              {sidebarView.archivedRepos.length === 0 &&
              sidebarView.archivedThreads.length === 0 ? (
                <div className="space-y-2 px-2 py-5 text-center text-[11.5px] text-[var(--text-muted)]">
                  <p>{zh ? "暂无已归档项目或会话" : "No archived projects or threads"}</p>
                  <Action
                    type="button"
                    onClick={resetFilters}
                    className="wb-secondary text-[11.5px]"
                  >
                    {zh ? "返回活跃列表" : "Back to active"}
                  </Action>
                </div>
              ) : (
                <>
                  {sidebarView.archivedRepos.length > 0 && (
                    <div className="space-y-0.5">
                      <div className="side-group-head">
                        <Archive size={11.5} />
                        <span>{zh ? "已归档项目" : "Archived Projects"}</span>
                        <span className="font-mono-num ml-auto text-[10px] opacity-70">
                          {sidebarView.archivedRepos.length}
                        </span>
                      </div>
                      {sidebarView.archivedRepos.map((repo) => (
                        <Action
                          key={repo.id}
                          className="side-thread flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                          disabled={viewOnly}
                          title={zh ? "恢复到项目列表" : "Restore project"}
                          onClick={() => {
                            void useWorkbenchStore.getState().changeProject(repo.id);
                            onNavigate?.();
                          }}
                        >
                          <span className="truncate">{repo.name}</span>
                          <ArchiveRestore size={13} className="shrink-0 opacity-75" />
                        </Action>
                      ))}
                    </div>
                  )}
                  {sidebarView.archivedThreads.length > 0 && (
                    <div className="space-y-0.5">
                      <div className="side-group-head">
                        <Archive size={11.5} />
                        <span>{zh ? "已归档 / 回收站会话" : "Archived Sessions"}</span>
                        <span className="font-mono-num ml-auto text-[10px] opacity-70">
                          {sidebarView.archivedThreads.length}
                        </span>
                      </div>
                      {sidebarView.archivedThreads.map((th) => (
                        <div
                          key={th.id}
                          className="flex items-center justify-between gap-1.5 rounded-md px-2 py-1 text-[12px] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)]"
                        >
                          <span className="min-w-0 flex-1 truncate">{th.title}</span>
                          {!viewOnly && (
                            <Action
                              type="button"
                              title={zh ? "恢复会话" : "Restore session"}
                              onClick={() =>
                                void editDesk({ action: "restore", threadId: th.id })
                              }
                              className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] text-[var(--accent-sky)] hover:bg-[var(--accent-sky)]/10"
                            >
                              <RotateCcw size={11.5} />
                              <span>{zh ? "恢复" : "Restore"}</span>
                            </Action>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>
          ) : repos.length === 0 ? (
            <div className="px-2 py-4 text-center">
              <p className="mb-2.5 text-[11.5px] text-[var(--text-muted)]">
                {zh ? "尚未打开本地或远程项目" : "No projects opened yet"}
              </p>
              {!viewOnly && (
                <Action
                  type="button"
                  onClick={() => {
                    if (supportsLocal) {
                      setOnboardingDismissed(false);
                      void platform.native.pickLocalFolder().then((path) => {
                        if (path)
                          void useWorkbenchStore
                            .getState()
                            .openLocalRepository(path);
                        else document.getElementById("local-repo-path")?.focus();
                      });
                    } else setModal("addNodeOpen", true);
                    onNavigate?.();
                  }}
                  className="wb-secondary w-full justify-center text-[12px]"
                >
                  <Plus size={13.5} />
                  {supportsLocal ? t("sidebar.openRepo") : t("sidebar.addNode")}
                </Action>
              )}
            </div>
          ) : sidebarView.sections.length === 0 &&
            sidebarView.pinnedThreads.length === 0 ? (
            <div className="space-y-2 px-2 py-5 text-center text-[11.5px] text-[var(--text-muted)]">
              <p>{zh ? "没有匹配的会话或项目" : "No matching projects or threads"}</p>
              <Action
                type="button"
                onClick={() => {
                  setSidebarQuery("");
                  resetFilters();
                }}
                className="wb-secondary text-[11.5px]"
              >
                {zh ? "清除筛选" : "Clear filter"}
              </Action>
            </div>
          ) : (
            <div className="space-y-2.5">
              {/* Pinned Threads Section (Manual + Auto Pin) */}
              {sidebarView.pinnedThreads.length > 0 && (
                <div className="space-y-0.5">
                  <Action
                    type="button"
                    aria-expanded={pinnedOpen}
                    onClick={() => setPinnedOpen((v) => !v)}
                    className="side-group-head w-full"
                  >
                    {pinnedOpen ? (
                      <ChevronDown size={11.5} />
                    ) : (
                      <ChevronRight size={11.5} />
                    )}
                    <Pin size={11} className="text-[var(--accent-sky)]" />
                    <span>{zh ? "已置顶" : "Pinned"}</span>
                    <span className="font-mono-num ml-auto text-[10px] opacity-70">
                      {sidebarView.pinnedThreads.length}
                    </span>
                  </Action>
                  {pinnedOpen &&
                    sidebarView.pinnedThreads.map(({ thread: th, autoPinned }) => (
                      <SidebarThreadRow
                        key={`pin:${th.id}`}
                        thread={th}
                        depth={0}
                        selected={
                          workspaceView === "chat" && th.id === activeThreadId
                        }
                        unread={unreadThreadIds.has(th.id)}
                        pinned={pinnedThreadSet.has(th.id)}
                        autoPinned={autoPinned}
                        subtitleText={subtitleForThread(th)}
                        showDiffStats={showDiffStats}
                        showProviderBadge={showProviderBadge}
                        showUnreadDot={showUnreadDot}
                        zh={zh}
                        multiSelectMode={multiSelectMode}
                        checked={selectedThreadSet.has(th.id)}
                        onSelect={handleSelectThread}
                        onTogglePin={handleTogglePinThread}
                      />
                    ))}
                </div>
              )}

              {/* Grouped Sections */}
              {sidebarView.sections.map((section) => {
                if (section.kind === "project" || section.kind === "repo") {
                  const repo = section.repo!;
                  const repoWts = section.worktrees;
                  const repoThreads = section.threads;
                  const current = repoWts.find((w) => w.id === activeWorktreeId);
                  const target =
                    current ?? repoWts.find((w) => w.isMain) ?? repoWts[0];
                  const open = (compose: boolean) => {
                    if (!target) return;
                    if (compose) openStarter(target.id);
                    else void selectWorktree(target.id, true);
                    onNavigate?.();
                  };
                  const idSet = new Set(repoThreads.map((th) => th.id));
                  const childrenMap = new Map<string, Thread[]>();
                  const roots: Thread[] = [];
                  for (const th of repoThreads) {
                    if (!th.parentThreadId || !idSet.has(th.parentThreadId)) {
                      roots.push(th);
                    } else {
                      const list = childrenMap.get(th.parentThreadId);
                      if (list) list.push(th);
                      else childrenMap.set(th.parentThreadId, [th]);
                    }
                  }
                  const allRepoIds = sidebarView.sections
                    .filter((s) => s.repo)
                    .map((s) => s.repo!.id);
                  const groupThreadIds = repoThreads.map((th) => th.id);
                  repoThreadIdsRef.current.set(repo.id, groupThreadIds);
                  const renderRow = (th: Thread, depth: number) => {
                    const selected =
                      workspaceView === "chat" && !roverOpen && th.id === activeThreadId;
                    const kids = childrenMap.get(th.id) ?? [];
                    const dropState =
                      dropThreadTarget?.id === th.id ? dropThreadTarget.pos : null;
                    return (
                      <div key={th.id}>
                        <SidebarThreadRow
                          thread={th}
                          depth={depth}
                          selected={selected}
                          unread={unreadThreadIds.has(th.id)}
                          pinned={pinnedThreadSet.has(th.id)}
                          subtitleText={subtitleForThread(th)}
                          showDiffStats={showDiffStats}
                          showProviderBadge={showProviderBadge}
                          showUnreadDot={showUnreadDot}
                          zh={zh}
                          multiSelectMode={multiSelectMode}
                          checked={selectedThreadSet.has(th.id)}
                          draggable={canDragReorder && depth === 0}
                          dropState={dropState}
                          dragRepoId={repo.id}
                          onDragStart={canDragReorder && depth === 0 ? handleThreadDragStart : undefined}
                          onDragOver={canDragReorder && depth === 0 ? handleThreadDragOver : undefined}
                          onDragLeave={canDragReorder && depth === 0 ? handleThreadDragLeave : undefined}
                          onDrop={canDragReorder && depth === 0 ? handleThreadDrop : undefined}
                          onDragEnd={canDragReorder && depth === 0 ? handleThreadDragEnd : undefined}
                          onSelect={handleSelectThread}
                          onTogglePin={handleTogglePinThread}
                        />
                        {kids.map((child) => renderRow(child, depth + 1))}
                      </div>
                    );
                  };
                  const repoDropPos =
                    dropRepoTarget?.id === repo.id ? dropRepoTarget.pos : null;
                  return (
                    <div key={section.id} className="space-y-0.5">
                      <div
                        className={`side-tree flex items-center rounded-md ${
                          dragRepoId === repo.id ? "is-dragging" : ""
                        } ${
                          repoDropPos === "before"
                            ? "is-drop-before"
                            : repoDropPos === "after"
                              ? "is-drop-after"
                              : ""
                        }`}
                        data-repo-id={repo.id}
                        data-current={!!current && !activeThreadId}
                        draggable={canDragReorder}
                        onDragStart={(e) => {
                          if (!canDragReorder) return;
                          setDragRepoId(repo.id);
                          e.dataTransfer.effectAllowed = "move";
                          e.dataTransfer.setData("text/x-prover-repo", repo.id);
                        }}
                        onDragOver={(e) => {
                          if (!canDragReorder || !dragRepoId || dragRepoId === repo.id) return;
                          e.preventDefault();
                          const rect = e.currentTarget.getBoundingClientRect();
                          const pos = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
                          setDropRepoTarget({ id: repo.id, pos });
                        }}
                        onDragLeave={() => {
                          setDropRepoTarget((prev) => (prev?.id === repo.id ? null : prev));
                        }}
                        onDrop={(e) => {
                          if (!canDragReorder || !dragRepoId || dragRepoId === repo.id) return;
                          e.preventDefault();
                          reorderRepo(activeNodeId, dragRepoId, repo.id, allRepoIds);
                          setDragRepoId(null);
                          setDropRepoTarget(null);
                        }}
                        onDragEnd={() => {
                          setDragRepoId(null);
                          setDropRepoTarget(null);
                        }}
                      >
                        <Action
                          className="side-repo flex-1"
                          title={repo.name}
                          disabled={!target}
                          onClick={() => open(false)}
                        >
                          <FolderOpen
                            size={14}
                            className="text-[var(--text-muted)]"
                          />
                          <span className="truncate">{repo.name}</span>
                          {section.pinned && (
                            <Pin
                              size={10.5}
                              aria-label={zh ? "已置顶项目" : "Pinned project"}
                              className="shrink-0 text-[var(--accent-sky)] opacity-85"
                            />
                          )}
                        </Action>
                        <Action
                          type="button"
                          className="side-pin"
                          title={
                            section.pinned
                              ? zh
                                ? "取消置顶项目"
                                : "Unpin project"
                              : zh
                                ? "置顶项目"
                                : "Pin project"
                          }
                          aria-label={
                            section.pinned
                              ? zh
                                ? "取消置顶项目"
                                : "Unpin project"
                              : zh
                                ? "置顶项目"
                                : "Pin project"
                          }
                          aria-pressed={!!section.pinned}
                          onClick={() => togglePinRepo(activeNodeId, repo.id)}
                        >
                          {section.pinned ? <PinOff size={12.5} /> : <Pin size={12.5} />}
                        </Action>
                        <ProjectMenu
                          repoId={repo.id}
                          trees={repoWts}
                          target={target}
                          pinned={!!section.pinned}
                          onTogglePin={() => togglePinRepo(activeNodeId, repo.id)}
                          onNavigate={onNavigate}
                        />
                        {!viewOnly && target && (
                          <Action
                            className="side-new"
                            title={t("sidebar.newThread")}
                            aria-label={t("sidebar.newThread")}
                            onClick={() => open(true)}
                          >
                            <SquarePen size={13.5} />
                          </Action>
                        )}
                      </div>
                      {roots.map((th) => renderRow(th, 0))}
                    </div>
                  );
                }

                // Environment / Status / Flat sections
                return (
                  <div key={section.id} className="space-y-0.5">
                    {section.kind !== "flat" && (
                      <div className="side-group-head">
                        {section.kind === "environment" ? (
                          section.id === "env:local" ? (
                            <Laptop size={11.5} />
                          ) : (
                            <Server size={11.5} />
                          )
                        ) : section.statusKey === "needs_you" ? (
                          <span className="h-2 w-2 rounded-full bg-[var(--accent-amber)]" />
                        ) : section.statusKey === "working" ? (
                          <span className="dot-working h-2 w-2 rounded-full" />
                        ) : section.statusKey === "error" ? (
                          <span className="h-2 w-2 rounded-full bg-[var(--accent-rose)]" />
                        ) : (
                          <span className="h-2 w-2 rounded-full bg-[var(--text-muted)]" />
                        )}
                        <span className="truncate">{section.label}</span>
                        <span className="font-mono-num ml-auto text-[10px] opacity-70">
                          {section.threads.length}
                        </span>
                      </div>
                    )}
                    {section.threads.map((th) => (
                      <SidebarThreadRow
                        key={th.id}
                        thread={th}
                        depth={0}
                        selected={
                          workspaceView === "chat" && th.id === activeThreadId
                        }
                        unread={unreadThreadIds.has(th.id)}
                        pinned={pinnedThreadSet.has(th.id)}
                        subtitleText={subtitleForThread(th)}
                        showDiffStats={showDiffStats}
                        showProviderBadge={showProviderBadge}
                        showUnreadDot={showUnreadDot}
                        zh={zh}
                        multiSelectMode={multiSelectMode}
                        checked={selectedThreadSet.has(th.id)}
                        onSelect={handleSelectThread}
                        onTogglePin={handleTogglePinThread}
                      />
                    ))}
                  </div>
                );
              })}
            </div>
          )}
          {!archivedOnly && archived.length > 0 && (
            <div className="project-archive">
              <Action
                className="model-row"
                aria-expanded={showArchive}
                onClick={() => expand(!showArchive)}
              >
                <Archive size={13.5} />
                {zh ? "已归档" : "Archived"} · {archived.length}
                <ChevronDown size={13} />
              </Action>
              {showArchive &&
                archived.map((repo) => (
                  <Action
                    key={repo.id}
                    className="model-row"
                    disabled={viewOnly}
                    title={zh ? "恢复到项目列表" : "Restore to projects"}
                    onClick={() => {
                      void useWorkbenchStore.getState().changeProject(repo.id);
                      onNavigate?.();
                    }}
                  >
                    <span className="truncate">{repo.name}</span>
                    <ArchiveRestore size={13.5} />
                  </Action>
                ))}
            </div>
          )}
        </div>
          </>
        )}

        {/* Anchored Bottom-Left Footer (t3code SidebarChromeFooter pattern — Desktop & Mobile) */}
        {workspaceView === "chat" && multiSelectMode && (
          <div className="side-batch-bar" role="region" aria-label={zh ? "批量操作栏" : "Batch actions"}>
            <div className="flex items-center justify-between gap-1 text-[11px]">
              <span className="font-semibold text-[var(--text-primary)]">
                {zh ? `已选 ${selectedThreadIds.length} 项` : `${selectedThreadIds.length} selected`}
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  className="text-[10.5px] text-[var(--accent-sky)] hover:underline"
                  disabled={batchBusy}
                  onClick={()=>{
                    const ids=new Set(visibleThreadIds);
                    const entries=groupContainer.current?.querySelectorAll<HTMLButtonElement>(".group-entry[data-node]:enabled");
                    entries?.forEach(el=>{
                      if(el.dataset.node===activeNodeId&&el.dataset.member)ids.add(el.dataset.member);
                    });
                    setSelectedThreadIds(Array.from(ids));
                  }}
                >
                  {zh ? "全选" : "All"}
                </button>
                <button
                  type="button"
                  className="text-[10.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  disabled={batchBusy}
                onClick={exitMultiSelect}
                >
                  {zh ? "取消" : "Cancel"}
                </button>
              </div>
            </div>
            <BatchReceipts zh={zh} results={batchResults}/>
            {retry && <Action type="button" className="batch-retry" disabled={batchBusy||viewOnly}
              onClick={()=>retry==="trash"?setBatchTrash(prepare("trash")):void applyBatch(prepare("archive"))}>
              <RotateCcw size={13}/>{zh?"重试未完成项":"Retry unfinished"}
            </Action>}
            <GroupBatchAction key={activeNodeId} ids={selectedThreadIds} disabled={batchBusy||viewOnly} done={exitMultiSelect}/>
            <div className="grid grid-cols-3 gap-1">
              <Action
                type="button"
                disabled={viewOnly || selectedThreadIds.length === 0 || batchBusy}
                onClick={() => {
                  setBatchPinThreads(activeNodeId, selectedThreadIds, !allSelectedPinned);
                  exitMultiSelect();
                }}
                className="inline-flex items-center justify-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-1 text-[10.5px] disabled:opacity-40"
              >
                {allSelectedPinned ? <PinOff size={11.5} /> : <Pin size={11.5} />}
                <span>{allSelectedPinned ? (zh ? "取消置顶" : "Unpin") : zh ? "置顶" : "Pin"}</span>
              </Action>
              <Action
                type="button"
                disabled={viewOnly || selectedThreadIds.length === 0 || batchBusy}
                onClick={() => void applyBatch(prepare("archive"))}
                className="inline-flex items-center justify-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-1.5 py-1 text-[10.5px] disabled:opacity-40"
              >
                <Archive size={11.5} />
                <span>{zh ? "归档" : "Archive"}</span>
              </Action>
              <Action
                type="button"
                disabled={viewOnly || selectedThreadIds.length === 0 || batchBusy}
                onClick={() => setBatchTrash(prepare("trash"))}
                className="inline-flex items-center justify-center gap-1 rounded-md border border-[var(--accent-rose)]/40 bg-[var(--accent-rose)]/10 px-1.5 py-1 text-[10.5px] text-[var(--accent-rose)] disabled:opacity-40"
              >
                <Trash2 size={11.5} />
                <span>{zh ? "回收站" : "Trash"}</span>
              </Action>
            </div>
          </div>
        )}
        <footer className="side-footer">
          <Action
            type="button"
            aria-label={t("sidebar.settings")}
            title={`${t("sidebar.settings")}${settingsKey ? " ("+settingsKey+")" : ""}`}
            onClick={() => {
              openSettings("general");
              onNavigate?.();
            }}
            className="side-footer-settings prism-focus"
          >
            <Settings size={13.5} className="shrink-0" />
            <span aria-hidden="true" className="truncate">
              {t("sidebar.settings")}
            </span>
          </Action>

          <Action
            type="button"
            onClick={cycleTheme}
            title={`${t("settings.theme.title")}: ${themeLabel}`}
            aria-label={`${t("settings.theme.title")}: ${themeLabel}`}
            className="side-footer-icon prism-focus"
          >
            <ThemeIcon size={13.5} />
          </Action>

          {features.remoteAccess && supportsLocal && (
            <Action
              type="button"
              disabled={viewOnly || remoteControlBusy}
              aria-pressed={remoteControlEnabled}
              onClick={() => void toggleRemoteControl(!remoteControlEnabled)}
              title={
                remoteControlEnabled
                  ? `${t("sidebar.remoteOn")} — ${t("settings.remote.onDesc")}`
                  : `${t("sidebar.remoteOff")} — ${t("settings.remote.offDesc")}`
              }
              aria-label={
                remoteControlEnabled
                  ? t("sidebar.remoteOn")
                  : t("sidebar.remoteOff")
              }
              className={`side-footer-icon prism-focus relative disabled:opacity-50 ${
                remoteControlEnabled ? "text-[var(--accent-emerald)]" : ""
              }`}
            >
              <Radio size={14} />
              {remoteControlEnabled && (
                <span
                  aria-hidden="true"
                  className="absolute top-1 right-1 h-1.5 w-1.5 rounded-full bg-[var(--accent-emerald)]"
                />
              )}
            </Action>
          )}
        </footer>
      </nav>
      <Modal
        open={!!batchTrash}
        onClose={() => {
          if (!batchBusy) setBatchTrash(undefined);
        }}
        title={zh ? "批量移入回收站" : "Move Selected Threads to Trash"}
        subtitle={
          zh
            ? `共 ${selectedThreadIds.length} 个会话将移入回收站，项目代码与分支不受影响。`
            : `${selectedThreadIds.length} thread(s) will move to trash. Code and branches stay intact.`
        }
        maxWidthClass="max-w-sm"
      >
        <div className="flex justify-end gap-2">
          <Action
            type="button"
            disabled={batchBusy}
            onClick={() => setBatchTrash(undefined)}
            className="rounded-lg border border-[var(--border-subtle)] px-3 py-1.5 text-[12px]"
          >
            {zh ? "取消" : "Cancel"}
          </Action>
          <Action
            type="button"
            disabled={batchBusy}
            onClick={() => batchTrash && void applyBatch(batchTrash)}
            className="rounded-lg bg-[var(--accent-rose)] px-3 py-1.5 text-[12px] font-semibold text-white disabled:opacity-40"
          >
            {zh ? "确认移入回收站" : "Confirm Trash"}
          </Action>
        </div>
      </Modal>
    </aside>
  );
}

function ProjectMenu({
  repoId,
  trees,
  target,
  pinned,
  onTogglePin,
  onNavigate,
}: {
  repoId: string;
  trees: Worktree[];
  target?: Worktree;
  pinned: boolean;
  onTogglePin: () => void;
  onNavigate?: () => void;
}) {
  const [menu, setMenu] = useState<{
    anchor: HTMLElement;
    page: string;
  } | null>(null);
  const popup = useAnchoredMenu(menu, () => setMenu(null));
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const t = useT();
  const viewOnly = useWorkbenchStore((s) => s.access === "view");
  const store = useWorkbenchStore.getState;
  const select = (tree: Worktree) => {
    setMenu(null);
    void store().selectWorktree(tree.id, true);
    onNavigate?.();
  };
  const copy = async () => {
    if (!target) return;
    setMenu(null);
    try {
      await platform.clipboard.writeText(target.path);
      store().showToast(
        zh ? "已复制工作区路径" : "Workspace path copied",
        "success",
      );
    } catch {
      store().showToast(
        zh ? "无法访问剪贴板" : "Clipboard unavailable",
        "error",
      );
    }
  };
  return (
    <>
      <Action
        type="button"
        className="side-more"
        title={zh ? "项目选项" : "Project options"}
        aria-expanded={!!menu}
        onClick={(e) =>
          setMenu(menu ? null : { anchor: e.currentTarget, page: "project" })
        }
      >
        <Ellipsis size={14} />
      </Action>
      {menu &&
        createPortal(
          <div
            ref={popup}
            className="runtime-menu project-menu"
            role="group"
            aria-label={zh ? "项目选项" : "Project options"}
          >
            {menu.page === "remove" ? (
              <>
                <p className="p-2 text-sm">
                  {zh
                    ? "仅从本机列表移除。代码、分支和会话均会保留，可在「设置 → 通用」恢复。"
                    : "Keep code, branches and sessions. Restore this project in Settings → General."}
                </p>
                <Action className="model-row" onClick={() => setMenu(null)}>
                  {zh ? "取消" : "Cancel"}
                </Action>
                <Action
                  className="model-row project-remove"
                  onClick={() => {
                    setMenu(null);
                    void store().changeProject(repoId, "removed");
                  }}
                >
                  {zh ? "确认移除" : "Remove from list"}
                </Action>
              </>
            ) : (
              <>
                <Action
                  className="model-row"
                  onClick={() => {
                    setMenu(null);
                    onTogglePin();
                  }}
                >
                  {pinned ? <PinOff size={15} /> : <Pin size={15} />}
                  {pinned
                    ? zh
                      ? "取消置顶项目"
                      : "Unpin project"
                    : zh
                      ? "置顶项目"
                      : "Pin project"}
                </Action>
                {target && (
                  <Action
                    className="model-row"
                    title={target.path}
                    onClick={() => void copy()}
                  >
                    <Copy size={15} />
                    {zh ? "复制工作区路径" : "Copy workspace path"}
                  </Action>
                )}
                {!viewOnly && <FolderAction repoId={repoId} close={()=>setMenu(null)} />}
                {!viewOnly && target && features.worktree && hasGit(target) && (
                  <Action
                    className="model-row"
                    onClick={() => {
                      select(target);
                      store().setModal("newWorktreeOpen", true);
                    }}
                  >
                    <GitBranch size={15} />
                    {t("sidebar.newWorktree")}
                  </Action>
                )}
                {trees.length > 1 && (
                  <>
                    <header>{zh ? "切换工作树" : "Switch worktree"}</header>
                    {trees.map((w) => (
                      <Action
                        key={w.id}
                        className="model-row"
                        title={w.path}
                        aria-pressed={w.id === target?.id}
                        onClick={() => select(w)}
                      >
                        <span className="truncate">{w.branch}</span>
                        {w.id === target?.id && <Check size={15} />}
                      </Action>
                    ))}
                  </>
                )}
                {!viewOnly && (
                  <div className="mt-1 border-t border-[var(--border-subtle)] pt-1">
                    <Action
                      className="model-row"
                      onClick={() => {
                        setMenu(null);
                        void store().changeProject(repoId, "archived");
                      }}
                    >
                      <Archive size={15} />
                      {zh ? "归档项目" : "Archive project"}
                    </Action>
                    <Action
                      className="model-row project-remove"
                      onClick={() => setMenu({ ...menu, page: "remove" })}
                    >
                      <FolderMinus size={15} />
                      {zh ? "从本机列表移除…" : "Remove from this device…"}
                    </Action>
                  </div>
                )}
              </>
            )}
          </div>,
          menu.anchor.closest("dialog,.rover-root") ?? document.body,
        )}
    </>
  );
}
