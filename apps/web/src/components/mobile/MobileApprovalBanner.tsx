import { Action } from "@/components/ui/Controls";
import { AlertTriangle, ArrowRight } from "lucide-react";
import { scopeOf, useDocuments } from "@/store/documents";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";

// Show the full request in its thread before allowing a decision.
export function MobileApprovalBanner() {
  const t = useT();
  const permissions = useWorkbenchStore((s) => s.permissions);
  const questions = useWorkbenchStore((s) => s.questions);
  const selectThread = useWorkbenchStore((s) => s.selectThread);
  const thread = useWorkbenchStore(
    (s) => s.mobileTab === "chat" && s.activeThreadId,
  );
  const scope = useWorkbenchStore(scopeOf);
  const inDocument = useDocuments((s) =>
    s.tabs.some((tab) => tab.scope === scope && tab.id === s.active),
  );
  const pending = [...permissions, ...questions].filter(
    (p) => p.status === "pending" && (inDocument || p.threadId !== thread),
  );
  const first = pending[0];
  if (!first) return null;
  const approval = "actionKind" in first;

  return (
    <Action
      type="button"
      onClick={() => void selectThread(first.threadId)}
      className="flex min-h-11 shrink-0 items-center gap-2 border-b border-[var(--accent-amber)]/35 bg-[var(--accent-amber)]/10 px-3 py-2 text-left md:hidden"
    >
      <AlertTriangle className="h-4 w-4 shrink-0 text-[var(--accent-amber)]" />
      <span className="min-w-0 flex-1">
        <span className="block text-xs font-semibold">
          {approval ? t("dock.approval") : t("dock.question")} ·{" "}
          {pending.length}
        </span>
        <span className="block truncate text-xs text-[var(--text-secondary)]">
          {approval
            ? first.command || first.title
            : first.title || first.questions[0]?.prompt}
        </span>
      </span>
      <span className="text-xs">{t("mobile.jump")}</span>
      <ArrowRight className="h-4 w-4 shrink-0" />
    </Action>
  );
}
