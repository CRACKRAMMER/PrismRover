import { ArrowLeftRight, GitBranch, MessageSquare, Shield, Terminal } from "lucide-react";
import type { PermissionPolicy, Thread, ThreadViewMode, Worktree } from "@prism-rover/protocol";
import { ProviderBadge, ThreadStatusDot } from "@/components/ui/Badges";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";

export function ThreadControlBar({ thread, worktree }: { thread: Thread; worktree?: Worktree }) {
  const t = useT();
  const setThreadViewMode = useWorkbenchStore((s) => s.setThreadViewMode);
  const setThreadPolicy = useWorkbenchStore((s) => s.setThreadPolicy);
  const setModal = useWorkbenchStore((s) => s.setModal);

  const policies: Array<{ id: PermissionPolicy; label: string; hint: string }> = [
    { id: "supervised", label: t("thread.policy.supervised"), hint: t("thread.policy.supervisedHint") },
    { id: "auto_edit", label: t("thread.policy.auto_edit"), hint: t("thread.policy.auto_editHint") },
    { id: "full_access", label: t("thread.policy.full_access"), hint: t("thread.policy.full_accessHint") },
  ];

  const views: Array<{ id: ThreadViewMode; label: string; icon: typeof MessageSquare }> = [
    { id: "chat", label: t("thread.view.chat"), icon: MessageSquare },
    { id: "raw_cli", label: t("thread.view.raw"), icon: Terminal },
  ];

  const totalTokens = thread.inputTokens + thread.outputTokens;
  const tokStr = totalTokens >= 1000 ? `${(totalTokens / 1000).toFixed(1)}k` : String(totalTokens);

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#27272A] bg-[#111114] px-3 py-2">
      {/* Left: Title, Branch & Path */}
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <ThreadStatusDot status={thread.status} />
          <h2 className="truncate text-[13px] font-semibold text-zinc-100">{thread.title}</h2>
          <span className="font-mono-num hidden rounded border border-[#27272A] bg-[#09090B] px-1.5 py-px text-[10px] text-zinc-400 xl:inline">
            {tokStr} tok
          </span>
        </div>
        {worktree && (
          <div className="font-mono-num mt-0.5 flex items-center gap-2 truncate text-[11px] text-zinc-500">
            <span className="inline-flex items-center gap-1 text-zinc-300">
              <GitBranch className="h-3 w-3 text-zinc-500" />
              {worktree.branch}
            </span>
            <span className="hidden truncate sm:inline">{worktree.path}</span>
          </div>
        )}
      </div>

      {/* Right: Provider/Handoff + Chat/Raw CLI + 3-tier Permission Policy */}
      <div className="flex flex-wrap items-center gap-1.5">
        {/* Provider & Model + Handoff trigger */}
        <button
          type="button"
          onClick={() => setModal("handoffOpen", true)}
          title={t("thread.handoffTitle")}
          className="prism-focus flex items-center gap-1.5 rounded border border-[#27272A] bg-[#18181B] px-2 py-1 text-[11px] text-zinc-200 hover:border-[#3F3F46]"
        >
          <ProviderBadge provider={thread.provider} />
          <span className="font-mono-num hidden max-w-[120px] truncate text-zinc-400 sm:inline">{thread.model}</span>
          <ArrowLeftRight className="h-3 w-3 text-zinc-400" />
          <span className="hidden text-[10.5px] font-medium text-zinc-300 lg:inline">{t("thread.handoff")}</span>
        </button>

        {/* Chat UI / Raw CLI toggle */}
        <div className="flex items-center rounded border border-[#27272A] bg-[#09090B] p-0.5 text-[11px]">
          {views.map((v) => {
            const Icon = v.icon;
            const active = thread.viewMode === v.id;
            return (
              <button
                key={v.id}
                type="button"
                onClick={() => void setThreadViewMode(thread.id, v.id)}
                className={`flex items-center gap-1 rounded-sm px-2 py-0.5 font-medium transition-colors ${
                  active ? "bg-[#18181B] text-zinc-100" : "text-zinc-500 hover:text-zinc-300"
                }`}
              >
                <Icon className="h-3 w-3" />
                <span>{v.label}</span>
              </button>
            );
          })}
        </div>

        {/* 3-tier Permission Policy segmented control */}
        <div
          className="flex items-center rounded border border-[#27272A] bg-[#09090B] p-0.5 text-[10.5px]"
          role="group"
          aria-label="Permission policy"
        >
          <Shield className="mx-1 hidden h-3 w-3 text-zinc-500 sm:inline" />
          {policies.map((p) => {
            const active = thread.policy === p.id;
            const tone =
              active && p.id === "full_access"
                ? "bg-[#F59E0B]/15 text-[#F59E0B]"
                : active && p.id === "auto_edit"
                  ? "bg-[#38BDF8]/15 text-[#38BDF8]"
                  : active
                    ? "bg-[#18181B] text-zinc-100"
                    : "text-zinc-500 hover:text-zinc-300";
            return (
              <button
                key={p.id}
                type="button"
                title={p.hint}
                onClick={() => void setThreadPolicy(thread.id, p.id)}
                className={`rounded-sm px-1.5 py-0.5 font-medium transition-colors ${tone}`}
              >
                {p.label}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
