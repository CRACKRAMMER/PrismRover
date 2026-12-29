import {useNeedsYou, useInbox} from "../canvas/useNeedsYou";
import {features} from "@/platform/workspaces";
import { useDocuments } from "@/store/documents";
import { Action } from "@/components/ui/Controls";
import { GitCompare, MessageSquare, Terminal } from "lucide-react";
import {
  useT,
  useWorkbenchStore,
  type MobileTab,
} from "@/store/useWorkbenchStore";

export function MobileBottomTabs() {
  const t = useT();
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const mobileTab = useWorkbenchStore((s) => s.mobileTab);
  const setMobileTab = useWorkbenchStore((s) => s.setMobileTab);
  const {count:pendingCount}=useInbox(useNeedsYou());
  const activeWorktreeId = useWorkbenchStore((s) => s.activeWorktreeId);
  const gitDiffMap = useWorkbenchStore((s) => s.gitDiff);

  const diffCount = activeWorktreeId
    ? (gitDiffMap[activeWorktreeId]?.files.length ?? 0)
    : 0;

  const tabs: Array<{
    id: MobileTab;
    label: string;
    icon: typeof MessageSquare;
    badge?: number;
    amber?: boolean;
  }> = [
    {
      id: "chat",
      label: t("mobile.tab.chat"),
      icon: MessageSquare,
      badge: pendingCount,
      amber: true,
    },
    {
      id: "diff",
      label: t("mobile.tab.diff"),
      icon: GitCompare,
      badge: diffCount,
    },
    { id: "pty", label: t("mobile.tab.pty"), icon: Terminal },
  ];

  return (
    <nav
      aria-label={zh ? "工作区导航" : "Mobile workspace tabs"}
      className="mobile-tabs grid shrink-0 grid-cols-3 border-t border-[var(--border-subtle)] bg-[var(--bg-sidebar)] pb-[env(safe-area-inset-bottom)] md:hidden"
    >
      {tabs.filter(tab=>features.terminal||tab.id!=="pty").map((tab) => {
        const Icon = tab.icon;
        const active = mobileTab === tab.id;
        return (
          <Action
            key={tab.id}
            aria-current={active ? "page" : undefined}
            aria-label={tab.id==="chat"&&pendingCount>0?tab.label+" · "+pendingCount+(zh?" 待处理":" pending"):undefined}
            type="button"
            onClick={() => {
              if (tab.id === "chat") useDocuments.getState().focus();
              setMobileTab(tab.id);
            }}
            className={`relative flex flex-col items-center justify-center gap-0.5 py-2 text-[10.5px] font-medium transition-colors ${
              active ? "text-[var(--text-primary)]" : "text-[var(--text-muted)]"
            }`}
          >
            {active && (
              <span className="absolute inset-x-6 top-0 h-[2px] rounded-b bg-[var(--accent-sky)]" />
            )}
            <div className="relative">
              <Icon className="h-4 w-4" />
              {tab.badge !== undefined && tab.badge > 0 && (
                <span
                  data-testid={tab.id==="chat"?"mobile-pending":undefined}
                  className={`font-mono-num absolute -top-1.5 -right-3 rounded-full px-1 text-[9px] font-bold ${
                    tab.amber
                      ? "bg-[var(--accent-amber)] text-white"
                      : "bg-[var(--bg-elevated)] text-[var(--text-primary)] border border-[var(--border-subtle)]"
                  }`}
                >
                  {tab.badge}
                </span>
              )}
            </div>
            <span>{tab.label}</span>
          </Action>
        );
      })}
    </nav>
  );
}
