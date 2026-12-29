import { Suspense, lazy, useEffect, useState } from "react";
import { useFolders } from "../modals/Folders";
import { hasGit, allowed, activeGit, features } from "@/platform/workspaces";
import { folderName } from "@/store/folders";
import { Choice } from "../ui/Controls";
import { PaneErrorBoundary } from "../ui/PaneErrorBoundary";
import {
  BookMarked,
  FolderTree,
  GitCompareArrows,
  GitFork,
  LayoutDashboard,
  MessageSquareDashed,
  Monitor,
  Network,
  Plug,
  SquareTerminal,
  Trophy,
} from "lucide-react";
import {
  DocumentStage,
  type ToolTabDescriptor,
} from "../documents/DocumentStage";
import { ThreadTerminalDrawer } from "../pty/ThreadTerminalDrawer";
import { scopeOf, useDocuments } from "@/store/documents";
import { useV2Store } from "@/store/useV2Store";
import {
  useT,
  useWorkbenchStore,
  type InspectorTab,
} from "@/store/useWorkbenchStore";

const LazyDiffReviewer = lazy(() =>
  import("./DiffReviewer").then((m) => ({ default: m.DiffReviewer })),
);
const LazyFileBrowserEditor = lazy(() =>
  import("./FileBrowserEditor").then((m) => ({ default: m.FileBrowserEditor })),
);
import {AutomationDockView} from "../Automation";
const LazyPortPreviewPanel = lazy(() =>
  import("./PortPreviewPanel").then((m) => ({ default: m.PortPreviewPanel })),
);
const LazyRoleHomePanel = lazy(() =>
  import("./RoleHomePanel").then((m) => ({ default: m.RoleHomePanel })),
);
const LazySessionDagPanel = lazy(() =>
  import("./SessionDagPanel").then((m) => ({ default: m.SessionDagPanel })),
);
const LazyRepoMemoryPanel = lazy(() =>
  import("./RepoMemoryPanel").then((m) => ({ default: m.RepoMemoryPanel })),
);
const LazyRacingMatrixView = lazy(() =>
  import("./RacingMatrixView").then((m) => ({ default: m.RacingMatrixView })),
);
const LazySideChatPanel = lazy(() =>
  import("./SideChatPanel").then((m) => ({ default: m.SideChatPanel })),
);
const LazyConnectorsPanel = lazy(() =>
  import("./ConnectorsPanel").then((m) => ({ default: m.ConnectorsPanel })),
);

function InspectorFallback() {
  return (
    <div className="flex h-full items-center justify-center text-[12px] text-[var(--text-muted)]">
      …
    </div>
  );
}

/**
 * Outer zero-overhead gate: executes zero heavy Zustand selectors or JSX catalog
 * allocations while the right inspector pane is collapsed.
 */
export function InspectorPane() {
  const open = useWorkbenchStore((s) => s.inspectorOpen);
  if (!open) return null;
  return <InspectorPaneBody />;
}

function InspectorPaneBody() {
  const t = useT();
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const selected = useWorkbenchStore((s) => s.inspectorTab);
  const openInspectorTabs = useWorkbenchStore((s) => s.openInspectorTabs);
  const setInspectorTab = useWorkbenchStore((s) => s.setInspectorTab);
  const closeToolTab = useWorkbenchStore((s) => s.closeToolTab);
  const mainGit = useWorkbenchStore(activeGit);
  const folders = useFolders();
  const git = mainGit || folders.some(hasGit);
  const tab = allowed(selected, git) ? selected : "files";
  const scope = useWorkbenchStore(scopeOf);
  const main = useWorkbenchStore((s) =>
    s.worktrees.find((w) => w.id === s.activeWorktreeId),
  );
  const [selectedRoot, choose] = useState("");
  const checkpoint = useWorkbenchStore((s) => s.checkpointDiffView);
  const diffScope = useWorkbenchStore((s) => s.diffScope);
  const ignoreWhitespace = useWorkbenchStore(s=>s.diffIgnoreWhitespace);

  const changes = useWorkbenchStore((s) =>
    s.activeWorktreeId ? s.gitDiff[s.activeWorktreeId]?.files.length : 0,
  );
  const ports = useWorkbenchStore(
    (s) =>
      s.portForwards.filter(
        (p) =>
          p.status !== "closed" &&
          (!p.worktreeId || p.worktreeId === s.activeWorktreeId),
      ).length,
  );
  const runningPtys = useWorkbenchStore(
    (s) =>
      s.ptySessions.filter(
        (p) =>
          p.status === "running" &&
          !p.internalMirror &&
          (!p.worktreeId || p.worktreeId === s.activeWorktreeId),
      ).length,
  );
  const activeThread = useWorkbenchStore((s) =>
    s.threads.find((th) => th.id === s.activeThreadId),
  );
  const sideChatCount = useWorkbenchStore((s) =>
    s.activeThreadId
      ? s.threads.filter((th) => th.sideChatParentId === s.activeThreadId).length
      : 0,
  );
  const roleMode = !features.codingAgents || !!activeThread?.roleId;
  const pendingCount = useWorkbenchStore(
    (s) =>
      s.permissions.filter((p) => p.status === "pending").length +
      s.questions.filter((q) => q.status === "pending").length,
  );
  const needsExtra = useV2Store(
    (s) =>
      s.needsYou.filter(
        (i) => i.kind === "quota_429" || i.kind === "verification_failed",
      ).length,
  );
  const homeCount = pendingCount + needsExtra;

  const catalog: ToolTabDescriptor[] = (
    roleMode
      ? [
          {
            id: "home" as InspectorTab,
            label: zh ? "总览" : "Home",
            icon: <LayoutDashboard size={13} />,
            tone: "sky" as const,
            badge: homeCount || undefined,
          },
          {
            id: "files" as InspectorTab,
            label: t("inspector.files"),
            icon: <FolderTree size={13} />,
            tone: "sky" as const,
          },
          ...(features.terminal
            ? [
                {
                  id: "pty" as InspectorTab,
                  label: t("inspector.pty"),
                  icon: <SquareTerminal size={13} />,
                  tone: "emerald" as const,
                  badge: runningPtys || undefined,
                },
              ]
            : []),
          ...(openInspectorTabs.includes("automation")
            ? [
                {
                  id: "automation" as InspectorTab,
                  label: "Computer Use",
                  icon: <Monitor size={13} />,
                  tone: "violet" as const,
                },
              ]
            : []),
          {
            id: "sidechat" as InspectorTab,
            label: zh ? "/btw 侧聊" : "/btw Side Chat",
            icon: <MessageSquareDashed size={13} />,
            tone: "sky" as const,
            badge: sideChatCount || undefined,
          },
          {
            id: "connectors" as InspectorTab,
            label: zh ? "连接器" : "Connectors",
            icon: <Plug size={13} />,
            tone: "sky" as const,
          },
        ]
      : [
          {
            id: "files" as InspectorTab,
            label: t("inspector.files"),
            icon: <FolderTree size={13} />,
            tone: "sky" as const,
          },
          {
            id: "diff" as InspectorTab,
            label: t("inspector.diff"),
            icon: <GitCompareArrows size={13} />,
            tone: "amber" as const,
            badge: changes || undefined,
          },
          ...(features.terminal
            ? [
                {
                  id: "pty" as InspectorTab,
                  label: t("inspector.pty"),
                  icon: <SquareTerminal size={13} />,
                  tone: "emerald" as const,
                  badge: runningPtys || undefined,
                },
              ]
            : []),
          {
            id: "sidechat" as InspectorTab,
            label: zh ? "/btw 侧聊" : "/btw Side Chat",
            icon: <MessageSquareDashed size={13} />,
            tone: "sky" as const,
            badge: sideChatCount || undefined,
          },
          ...(openInspectorTabs.includes("automation")
            ? [
                {
                  id: "automation" as InspectorTab,
                  label: "Computer Use",
                  icon: <Monitor size={13} />,
                  tone: "violet" as const,
                },
              ]
            : []),
          {
            id: "home" as InspectorTab,
            label: zh ? "总览" : "Home",
            icon: <LayoutDashboard size={13} />,
            tone: "sky" as const,
            badge: homeCount || undefined,
          },
          {
            id: "dag" as InspectorTab,
            label: zh ? "会话关系" : "Session map",
            icon: <GitFork size={13} />,
            tone: "violet" as const,
          },
          {
            id: "memory" as InspectorTab,
            label: zh ? "上下文记忆" : "Memory",
            icon: <BookMarked size={13} />,
            tone: "emerald" as const,
          },
          {
            id: "racing" as InspectorTab,
            label: zh ? "并行竞速" : "Racing",
            icon: <Trophy size={13} />,
            tone: "amber" as const,
          },
          {
            id: "connectors" as InspectorTab,
            label: zh ? "PR / 工单" : "Connectors",
            icon: <Plug size={13} />,
            tone: "sky" as const,
          },
          {
            id: "ports" as InspectorTab,
            label: t("inspector.ports"),
            icon: <Network size={13} />,
            tone: "emerald" as const,
            badge: ports || undefined,
          },
        ]
  ).filter((item) => allowed(item.id, git));

  const catalogById = new Map(catalog.map((item) => [item.id, item]));
  const openToolTabs: ToolTabDescriptor[] = openInspectorTabs
    .map((id) => catalogById.get(id))
    .filter((item): item is ToolTabDescriptor => !!item);

  const roots = main
    ? [main, ...folders].filter((w) => tab !== "diff" || hasGit(w))
    : [];
  const target =
    roots.find((w) => w.id === selectedRoot && !checkpoint) ?? roots[0];
  const extra = target?.id !== main?.id ? target?.id : undefined;

  useEffect(() => {
    choose("");
  }, [scope]);

  useEffect(() => {
    if (openInspectorTabs.includes("diff") && tab === "diff" && target)
      void useWorkbenchStore.getState().refreshWorktreeGit(target.id, { forceDiff: true });
  }, [openInspectorTabs, target?.id, tab, diffScope, ignoreWhitespace]);

  const hasDocs = useDocuments((s) => s.tabs.some((d) => d.scope === scope));
  if (openToolTabs.length === 0 && !hasDocs) return null;

  const activeTool = openToolTabs.some((tt) => tt.id === tab)
    ? tab
    : openToolTabs[openToolTabs.length - 1]?.id;

  return (
    <DocumentStage
      openToolTabs={openToolTabs}
      activeToolTab={activeTool}
      onSelectToolTab={setInspectorTab}
      onCloseToolTab={closeToolTab}
      availableTools={catalog}
    >
      {activeTool && (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {folders.length > 0 &&
            activeTool === "diff" &&
            !checkpoint && (
              <Choice
                aria-label={
                  useWorkbenchStore.getState().locale === "zh"
                    ? "工作目录"
                    : "Working folder"
                }
                value={target?.id}
                onChange={(e) => choose(e.target.value)}
              >
                {roots.map((w) => (
                  <option value={w.id} key={w.id}>
                    {folderName(w)} · {w.path}
                  </option>
                ))}
              </Choice>
            )}
          <div className="min-h-0 flex-1 overflow-hidden">
            <PaneErrorBoundary
              name={activeTool}
              resetKey={`${scope}:${activeTool}:${target?.id ?? ""}`}
            >
              <Suspense fallback={<InspectorFallback />}>
                {activeTool === "diff" && (
                  <LazyDiffReviewer key={scope + target?.id} folderId={extra} />
                )}
                {activeTool === "files" && <LazyFileBrowserEditor key={scope} />}
                {activeTool === "pty" && (
                  <ThreadTerminalDrawer key={scope} worktreeId={main?.id} />
                )}
                {activeTool === "automation" && <AutomationDockView />}
                {activeTool === "ports" && <LazyPortPreviewPanel />}
                {activeTool === "home" && <LazyRoleHomePanel />}
                {activeTool === "dag" && <LazySessionDagPanel />}
                {activeTool === "memory" && <LazyRepoMemoryPanel />}
                {activeTool === "racing" && <LazyRacingMatrixView />}
                {activeTool === "sidechat" && <LazySideChatPanel />}
                {activeTool === "connectors" && <LazyConnectorsPanel />}
              </Suspense>
            </PaneErrorBoundary>
          </div>
        </div>
      )}
    </DocumentStage>
  );
}
