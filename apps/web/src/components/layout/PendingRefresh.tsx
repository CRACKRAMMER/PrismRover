import { useState } from "react";
import { RotateCcw } from "lucide-react";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import { useV2Store } from "@/store/useV2Store";

// Reachable even from a folded sidebar or a phone without its drawer.
export function PendingRefresh() {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const partial = useWorkbenchStore((s) => s.decisionListsStale);
  const stale = useV2Store((s) => s.needsYouStale);
  const [busy, setBusy] = useState(false);
  if (!partial && !stale) return null;
  async function refresh() {
    if (busy) return;
    setBusy(true);
    try {
      await useWorkbenchStore.getState().refreshAll();
    } finally {
      setBusy(false);
    }
  }
  return (
    <div
      role="status"
      className="flex shrink-0 justify-center border-b border-[var(--border-subtle)] bg-[var(--bg-elevated)]"
    >
      <button
        type="button"
        disabled={busy}
        onClick={() => void refresh()}
        className="prism-focus flex min-h-9 items-center justify-center gap-2 px-3 py-1 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
      >
        <RotateCcw
          size={14}
          aria-hidden
          className={busy ? "motion-safe:animate-spin" : ""}
        />
        {zh
          ? "部分待办可能未更新，点击重试"
          : "Pending items may be out of date. Retry"}
      </button>
    </div>
  );
}
