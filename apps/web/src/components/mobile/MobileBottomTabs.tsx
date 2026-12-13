import { GitCompare, MessageSquare, Terminal } from "lucide-react";
import { useT, useWorkbenchStore, type MobileTab } from "@/store/useWorkbenchStore";

export function MobileBottomTabs() {
  const t = useT();
  const mobileTab = useWorkbenchStore((s) => s.mobileTab);
  const setMobileTab = useWorkbenchStore((s) => s.setMobileTab);
  const permissions = useWorkbenchStore((s) => s.permissions);
  const activeWorktreeId = useWorkbenchStore((s) => s.activeWorktreeId);
  const gitDiffMap = useWorkbenchStore((s) => s.gitDiff);

  const pendingCount = permissions.filter((p) => p.status === "pending").length;
  const diffCount = activeWorktreeId ? (gitDiffMap[activeWorktreeId]?.files.length ?? 0) : 0;

  const tabs: Array<{ id: MobileTab; label: string; icon: typeof MessageSquare; badge?: number; amber?: boolean }> = [
    { id: "chat", label: t("mobile.tab.chat"), icon: MessageSquare, badge: pendingCount, amber: true },
    { id: "diff", label: t("mobile.tab.diff"), icon: GitCompare, badge: diffCount },
    { id: "pty", label: t("mobile.tab.pty"), icon: Terminal },
  ];

  return (
    <nav
      aria-label="Mobile workspace tabs"
      className="grid shrink-0 grid-cols-3 border-t border-[#27272A] bg-[#111114] pb-[env(safe-area-inset-bottom)] md:hidden"
    >
      {tabs.map((tab) => {
        const Icon = tab.icon;
        const active = mobileTab === tab.id;
        return (
          <button
            key={tab.id}
            type="button"
            onClick={() => setMobileTab(tab.id)}
            className={`relative flex flex-col items-center justify-center gap-0.5 py-2 text-[10.5px] font-medium ${
              active ? "text-zinc-100" : "text-zinc-500"
            }`}
          >
            {active && <span className="absolute inset-x-6 top-0 h-[2px] rounded-b bg-[#38BDF8]" />}
            <div className="relative">
              <Icon className="h-4 w-4" />
              {tab.badge !== undefined && tab.badge > 0 && (
                <span
                  className={`font-mono-num absolute -top-1.5 -right-3 rounded-full px-1 text-[9px] font-bold ${
                    tab.amber ? "bg-[#F59E0B] text-[#09090B]" : "bg-[#27272A] text-zinc-200"
                  }`}
                >
                  {tab.badge}
                </span>
              )}
            </div>
            <span>{tab.label}</span>
          </button>
        );
      })}
    </nav>
  );
}
