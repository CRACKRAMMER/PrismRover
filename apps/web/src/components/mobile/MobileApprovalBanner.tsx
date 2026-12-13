import { AlertTriangle, ArrowRight, Check, X } from "lucide-react";
import { useT, useWorkbenchStore } from "@/store/useWorkbenchStore";

/** Sticky amber approval banner shown on mobile (< 768px) whenever an agent is blocked. */
export function MobileApprovalBanner() {
  const t = useT();
  const permissions = useWorkbenchStore((s) => s.permissions);
  const selectThread = useWorkbenchStore((s) => s.selectThread);
  const setMobileTab = useWorkbenchStore((s) => s.setMobileTab);
  const resolvePermission = useWorkbenchStore((s) => s.resolvePermission);

  const pending = permissions.filter((p) => p.status === "pending");
  if (pending.length === 0) return null;
  const first = pending[0];

  return (
    <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[#F59E0B]/40 bg-[#F59E0B]/12 px-2.5 py-2 md:hidden">
      <button
        type="button"
        onClick={() => {
          void selectThread(first.threadId);
          setMobileTab("chat");
        }}
        className="flex min-w-0 flex-1 items-center gap-2 text-left"
      >
        <AlertTriangle className="h-4 w-4 shrink-0 text-[#F59E0B]" />
        <div className="min-w-0">
          <div className="text-[11.5px] font-semibold text-[#F59E0B]">
            <span className="font-mono-num">{pending.length}</span> {t("mobile.bannerPending")}
          </div>
          <div className="font-mono-num truncate text-[10.5px] text-amber-200/80">
            {first.command ?? first.title}
          </div>
        </div>
      </button>

      <div className="flex shrink-0 items-center gap-1">
        <button
          type="button"
          onClick={() => void resolvePermission(first.id, "allow_once")}
          aria-label={t("timeline.allowOnce")}
          className="inline-flex items-center gap-1 rounded bg-[#F59E0B] px-2 py-1 text-[11px] font-semibold text-[#09090B]"
        >
          <Check className="h-3 w-3" />
          <span>{t("timeline.allowOnce")}</span>
        </button>
        <button
          type="button"
          onClick={() => void resolvePermission(first.id, "deny", "Denied from mobile banner")}
          aria-label={t("timeline.deny")}
          className="flex h-7 w-7 items-center justify-center rounded border border-[#F43F5E]/40 bg-[#111114] text-[#F43F5E]"
        >
          <X className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          onClick={() => {
            void selectThread(first.threadId);
            setMobileTab("chat");
          }}
          aria-label={t("mobile.jump")}
          className="flex h-7 w-7 items-center justify-center rounded border border-[#F59E0B]/40 bg-[#111114] text-[#F59E0B]"
        >
          <ArrowRight className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}
