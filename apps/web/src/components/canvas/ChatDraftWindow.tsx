import { useLayoutEffect, useState } from "react";
import { PanelsTopLeft } from "lucide-react";
import {
  type DraftTarget,
  type DraftReceiver,
  targetOf,
} from "@/store/draftTarget.logic";
import { threadDrafts } from "@/store/threadDrafts";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import { Action } from "@/components/ui/Controls";

// The controlled editor reads its initial document only once. Mount it after
// acquiring a window slot, and remount only on a deliberate change of slot.
export function useChatWindow(
  scope: string,
  drafts: Pick<typeof threadDrafts, "retain" | "open"> = threadDrafts,
) {
  const [ready, setReady] = useState<{ scope: string; generation: number }>();
  const [failed, setFailed] = useState<string>();
  useLayoutEffect(() => {
    let active = true;
    const release = drafts.retain(scope);
    void drafts.open(scope).then(
      () => {
        if (active) setReady({ scope, generation: 0 });
      },
      () => {
        if (active) setFailed(scope);
      },
    );
    return () => {
      active = false;
      release();
    };
  }, [scope, drafts]);
  return {
    ready: ready?.scope === scope ? ready.generation : undefined,
    failed: failed === scope,
    changed: () =>
      setReady((old) =>
        old?.scope === scope ? { scope, generation: old.generation + 1 } : old,
      ),
  };
}

export function DraftUnavailable() {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  return (
    <p role="alert" className="wb-note">
      {zh
        ? "无法打开本地草稿，请重新进入会话。"
        : "Could not open the local draft. Reopen this chat to try again."}
    </p>
  );
}

export function OtherWindowDrafts({
  scope,
  items,
  drafts = threadDrafts,
  disabled,
  allowed,
  changed,
}: {
  scope: string;
  items: ReturnType<typeof threadDrafts.otherWindows>;
  drafts?: Pick<typeof threadDrafts, "select">;
  disabled: boolean;
  allowed: () => boolean;
  changed: () => void;
}) {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const [busy, setBusy] = useState(false);
  if (!items.length) return null;
  async function select(key: string) {
    if (busy || disabled || !allowed()) return;
    const start = useWorkbenchStore.getState();
    const live = () => {
      const now = useWorkbenchStore.getState();
      return (
        start.transport === now.transport &&
        start.activeNodeId === now.activeNodeId &&
        now.access === "control" &&
        allowed()
      );
    };
    setBusy(true);
    try {
      if (await drafts.select(scope, key, live)) changed();
      else if (live())
        start.showToast(
          zh
            ? "草稿正由其他窗口编辑或内容已变化。当前草稿已保留。"
            : "Draft is still in use in another window or has changed. Your draft is unchanged.",
          "info",
        );
    } finally {
      setBusy(false);
    }
  }
  return (
    <section>
      <p className="wb-note px-1">
        {zh
          ? "其他窗口 · 切换会保留当前草稿"
          : "Other windows · Switching keeps this draft"}
      </p>
      {items.map(({ key, label, count }) => {
        const title = label || (zh ? "未发送的草稿" : "Unsent draft");
        return (
          <Action
            key={key}
            type="button"
            disabled={disabled || busy}
            aria-label={(zh ? "打开草稿 " : "Open draft ") + title}
            className="flex min-h-9 w-full min-w-0 items-center gap-2 rounded-lg px-2 text-left text-xs hover:bg-[var(--bg-hover)]"
            onClick={() => void select(key)}
          >
            <PanelsTopLeft size={14} aria-hidden />
            <span className="min-w-0 flex-1 truncate">{title}</span>
            {count > 0 && (
              <small>
                {zh ? "暂存 " : "Stashed "}
                {count}
              </small>
            )}
          </Action>
        );
      })}
    </section>
  );
}

export function DestinationNotice({
  previous,
  current,
  disabled,
  onConfirm,
}: {
  previous?: DraftTarget;
  current: DraftReceiver;
  disabled: boolean;
  onConfirm: () => void;
}) {
  const zh = useWorkbenchStore((s) => s.locale === "zh");
  const profiles = useWorkbenchStore((s) => s.apiProfiles);
  const instances = useWorkbenchStore((s) => s.providerInstances);
  const agents = useWorkbenchStore((s) => s.agents);
  function label({ provider, selection: s }: DraftTarget) {
    const profile = profiles.find((p) => p.id === s.profileId);
    const instance = instances.find((i) => i.id === s.instanceId);
    const name =
      profile?.name ||
      instance?.name ||
      agents.find((a) => a.id === provider)?.label ||
      provider;
    return s.model ? name + "/" + s.model : name;
  }
  const before = previous && label(previous);
  const after = label(targetOf(current));
  const changedAccount = before === after;
  return (
    <div
      role="status"
      className="mb-2 flex flex-wrap items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-[12px]"
    >
      <div className="min-w-0 flex-auto basis-52 [overflow-wrap:anywhere]">
        {changedAccount
          ? zh
            ? "模型相同，账号或实例已变化。请核对发送目标。"
            : "Same model, different account or instance. Check the destination."
          : zh
            ? "草稿接收方已变化，发送前请核对。"
            : "Draft destination changed. Check the assistant before sending."}
        <div className="text-[var(--text-secondary)]" dir="auto">
          {!changedAccount && (
            <>{before || (zh ? "原助手" : "Previous assistant")} → </>
          )}
          {after}
        </div>
      </div>
      <Action type="button" disabled={disabled} onClick={onConfirm}>
        {zh ? "使用当前助手" : "Use current assistant"}
      </Action>
    </div>
  );
}
