import { useEffect, useState } from "react";
import { useFolders } from "../modals/Folders";
import { hasGit, allowed, activeGit, features } from "@/platform/workspaces";
import { folderName } from "@/store/folders";
import { Choice } from "../ui/Controls";
import {
  BookMarked,
  FolderTree,
  GitCompareArrows,
  GitFork,
  LayoutDashboard,
  Network,
  Plug,
  ScanLine,
  SquareTerminal,
  Trophy,
} from "lucide-react";
import { AutomationDockView } from "../Automation";
import {
  DocumentStage,
  type ToolTabDescriptor,
} from "../documents/DocumentStage";
import { scopeOf, useDocuments } from "@/store/documents";
import { DiffReviewer } from "./DiffReviewer";
import { FileBrowserEditor } from "./FileBrowserEditor";
import { PtyPanel } from "./PtyPanel";
import { PortPreviewPanel } from "./PortPreviewPanel";
import { RoleHomePanel } from "./RoleHomePanel";
import { RacingMatrixView } from "./RacingMatrixView";
import { SessionDagPanel } from "./SessionDagPanel";
import { RepoMemoryPanel } from "./RepoMemoryPanel";
import { ConnectorsPanel } from "./ConnectorsPanel";
import { useV2Store } from "@/store/useV2Store";
import {
  useT,
  useWorkbenchStore,
  type InspectorTab,
} from "@/store/useWorkbenchStore";

export function InspectorPane() {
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
  const open = useWorkbenchStore((s) => s.inspectorOpen);
  const main = useWorkbenchStore((s) =>
    s.worktrees.find((w) => w.id === s.activeWorktreeId),
  );
  const [selectedRoot, choose] = useState("");
  const checkpoint = useWorkbenchStore((s) => s.checkpointDiffView);
  const diffScope = useWorkbenchStore((s) => s.diffScope);

  const changes = useWorkbenchStore((s) =>
    s.activeWorktreeId ? s.gitDiff[s.activeWorktreeId]?.files.length : 0,
  );
  const running = useWorkbenchStore(
    (s) =>
      s.ptySessions.filter(
        (p) =>
          p.status === "running" &&
          !p.internalMirror &&
          (!p.worktreeId || p.worktreeId === s.activeWorktreeId),
      ).length,
  );
  const ports = useWorkbenchStore(
    (s) =>
      s.portForwards.filter(
        (p) =>
          p.status !== "closed" &&
          (!p.worktreeId || p.worktreeId === s.activeWorktreeId),
      ).length,
  );
  const commands = useWorkbenchStore((s) =>
    s.threads.reduce((n, th) => {
      if (th.worktreeId !== s.activeWorktreeId || th.status !== "working")
        return n;
      const pending = new Set<string>();
      for (const e of s.threadEvents[th.id] ?? []) {
        if (e.turn !== th.turnCount) continue;
        if (
          e.kind === "tool_call" &&
          (e.payload.command ||
            /^(exec|shell|bash|run_command)$/i.test(e.payload.toolName))
        )
          pending.add(e.payload.callId);
        if (e.kind === "tool_result") pending.delete(e.payload.callId);
      }
      return n + pending.size;
    }, 0),
  );
  const activeThread = useWorkbenchStore((s) =>
    s.threads.find((th) => th.id === s.activeThreadId),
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
          ...(features.automation
            ? [
                {
                  id: "automation" as InspectorTab,
                  label: zh ? "Browser Use" : "Browser Use",
                  icon: <ScanLine size={13} />,
                  tone: "violet" as const,
                },
              ]
            : []),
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
          {
            id: "pty" as InspectorTab,
            label: t("inspector.pty"),
            icon: <SquareTerminal size={13} />,
            tone: "emerald" as const,
            badge: running || undefined,
            live: commands > 0,
            title: commands
              ? zh
                ? `正在执行 ${commands} 条命令`
                : `${commands} running commands`
              : t("inspector.pty"),
          },
          ...(features.automation
            ? [
                {
                  id: "automation" as InspectorTab,
                  label: "Browser Use",
                  icon: <ScanLine size={13} />,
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
            label: zh ? "会话拓扑" : "DAG",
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
    if (open && openInspectorTabs.includes("diff") && tab === "diff" && target)
      void useWorkbenchStore.getState().refreshWorktreeGit(target.id);
  }, [open, openInspectorTabs, target?.id, tab, diffScope]);

  const hasDocs = useDocuments((s) => s.tabs.some((d) => d.scope === scope));
  if (!open || (openToolTabs.length === 0 && !hasDocs)) return null;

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
      {open && activeTool && (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {folders.length > 0 &&
            (activeTool === "diff" || activeTool === "pty") &&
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
            {activeTool === "diff" && (
              <DiffReviewer key={scope + target?.id} folderId={extra} />
            )}
            {activeTool === "files" && <FileBrowserEditor key={scope} />}
            {activeTool === "pty" && <PtyPanel folderId={extra} />}
            {activeTool === "automation" && <AutomationDockView />}
            {activeTool === "ports" && <PortPreviewPanel />}
            {activeTool === "home" && <RoleHomePanel />}
            {activeTool === "dag" && <SessionDagPanel />}
            {activeTool === "memory" && <RepoMemoryPanel />}
            {activeTool === "racing" && <RacingMatrixView />}
            {activeTool === "connectors" && <ConnectorsPanel />}
          </div>
        </div>
      )}
    </DocumentStage>
  );
}
