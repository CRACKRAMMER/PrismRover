import { useEffect, useState } from "react";
import { useFolders } from "../modals/Folders";
import { hasGit } from "@/platform/workspaces";
import { folderName } from "@/store/folders";
import { Choice } from "../ui/Controls";
import { allowed, activeGit } from "@/platform/workspaces";
import { Action } from "@/components/ui/Controls";
import { Files, GitCompare, Network, Terminal } from "lucide-react";
import { DocumentStage } from "../documents/DocumentStage";
import { scopeOf, useDocuments } from "@/store/documents";
import { DiffReviewer } from "./DiffReviewer";
import { FileBrowserEditor } from "./FileBrowserEditor";
import { PtyPanel } from "./PtyPanel";
import { PortPreviewPanel } from "./PortPreviewPanel";
import {
  useT,
  useWorkbenchStore,
  type InspectorTab,
} from "@/store/useWorkbenchStore";

function ToolTabs() {
  const t = useT();
  const scope = useWorkbenchStore(scopeOf);
  const doc = useDocuments((s) =>
    s.tabs.some((tab) => tab.scope === scope && tab.id === s.active),
  );
  const selected = useWorkbenchStore((s) => s.inspectorTab);
  const mainGit = useWorkbenchStore(activeGit);
  const folders = useFolders();
  const git = mainGit || folders.some(hasGit);
  const tab = allowed(selected, git) ? selected : "files";
  const select = useWorkbenchStore((s) => s.setInspectorTab);
  const zh = useWorkbenchStore((s) => s.locale === "zh");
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
    s.threads.reduce((n, t) => {
      if (t.worktreeId !== s.activeWorktreeId || t.status !== "working")
        return n;
      const pending = new Set<string>();
      for (const e of s.threadEvents[t.id] ?? []) {
        if (e.turn !== t.turnCount) continue;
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
  const tools: [InspectorTab, string, typeof Files, number?][] = [
    ["files", t("inspector.files"), Files],
    ["diff", t("inspector.diff"), GitCompare, changes],
    ["pty", t("inspector.pty"), Terminal, running],
  ];
  if (ports || (!doc && tab === "ports"))
    tools.push(["ports", t("inspector.ports"), Network, ports]);
  return (
    <div
      className="panel-tools"
      role="group"
      aria-label={zh ? "工具" : "Tools"}
    >
      {tools
        .filter(([id]) => allowed(id, git))
        .map(([id, label, Icon, count]) => (
          <Action
            key={id}
            title={
              id === "pty" && commands
                ? zh
                  ? `正在执行 ${commands} 条命令`
                  : `${commands} running commands`
                : label
            }
            aria-label={label}
            aria-pressed={!doc && tab === id}
            onClick={() => select(id)}
          >
            <Icon size={16} />
            {id === "pty" && commands > 0 && (
              <i
                className="command-live"
                aria-label={zh ? "命令执行中" : "Running command"}
              />
            )}
            <span>{label}</span>
            {!!count && <small>{count}</small>}
          </Action>
        ))}
    </div>
  );
}

export function InspectorPane() {
  const selected = useWorkbenchStore((s) => s.inspectorTab);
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
    if (tab === "diff" && target)
      void useWorkbenchStore.getState().refreshWorktreeGit(target.id);
  }, [target?.id, tab, diffScope]);
  const hasDocs = useDocuments((s) => s.tabs.some((t) => t.scope === scope));
  if (!open && !hasDocs) return null;
  return (
    <DocumentStage tools={<ToolTabs />}>
      {open && (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {folders.length > 0 &&
            (tab === "diff" || tab === "pty") &&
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
            {tab === "diff" && (
              <DiffReviewer key={scope + target?.id} folderId={extra} />
            )}
            {tab === "files" && <FileBrowserEditor key={scope} />}
            {tab === "pty" && <PtyPanel folderId={extra} />}
            {tab === "ports" && <PortPreviewPanel />}
          </div>
        </div>
      )}
    </DocumentStage>
  );
}
