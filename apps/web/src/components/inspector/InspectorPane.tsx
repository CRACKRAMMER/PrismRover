import { Action } from "@/components/ui/Controls";
import { Files, GitCompare, ListChecks, Network, Terminal } from "lucide-react";
import { DocumentStage } from "../documents/DocumentStage";
import { scopeOf, useDocuments } from "@/store/documents";
import { DiffReviewer } from "./DiffReviewer";
import { FileBrowserEditor } from "./FileBrowserEditor";
import { PtyPanel } from "./PtyPanel";
import { PortPreviewPanel } from "./PortPreviewPanel";
import { PlanPanel } from "./PlanPanel";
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
  const tab = useWorkbenchStore((s) => s.inspectorTab);
  const select = useWorkbenchStore((s) => s.setInspectorTab);
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const changes = useWorkbenchStore((s) =>
    s.activeWorktreeId ? s.gitDiff[s.activeWorktreeId]?.files.length : 0,
  );
  const running = useWorkbenchStore(
    (s) =>
      s.ptySessions.filter((p) => p.status === "running" && !p.internalMirror)
        .length,
  );
  const ports = useWorkbenchStore((s) => s.portForwards.length);
  const tools: [InspectorTab, string, typeof Files, number?][] = [
    ["files", t("inspector.files"), Files],
    ["diff", t("inspector.diff"), GitCompare, changes],
    ["pty", t("inspector.pty"), Terminal, running],
    ["plan", zh ? "计划" : "Plan", ListChecks],
    ["ports", t("inspector.ports"), Network, ports],
  ];
  return (
    <div
      className="panel-tools"
      role="group"
      aria-label={zh ? "工具" : "Tools"}
    >
      {tools.map(([id, label, Icon, count]) => (
        <Action
          key={id}
          title={label}
          aria-label={label}
          aria-pressed={!doc && tab === id}
          onClick={() => select(id)}
        >
          <Icon size={16} />
          <span>{label}</span>
          {!!count && <small>{count}</small>}
        </Action>
      ))}
    </div>
  );
}

export function InspectorPane() {
  const tab = useWorkbenchStore((s) => s.inspectorTab);
  const scope = useWorkbenchStore(scopeOf);
  const open = useWorkbenchStore((s) => s.inspectorOpen);
  const hasDocs = useDocuments((s) => s.tabs.some((t) => t.scope === scope));
  if (!open && !hasDocs) return null;
  return (
    <DocumentStage tools={<ToolTabs />}>
      {open && (
        <div className="min-h-0 flex-1 overflow-hidden">
          {tab === "diff" && <DiffReviewer key={scope} />}
          {tab === "files" && <FileBrowserEditor key={scope} />}
          {tab === "pty" && <PtyPanel />}
          {tab === "ports" && <PortPreviewPanel />}
          {tab === "plan" && <PlanPanel />}
        </div>
      )}
    </DocumentStage>
  );
}
