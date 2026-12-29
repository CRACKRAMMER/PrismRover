import { useAttention } from "@/store/attention";
import { summarizeInbox } from "@/store/attention.logic";
import { useMemo } from "react";
import { create } from "zustand";
import { useV2Store } from "@/store/useV2Store";
import { useWorkbenchStore } from "@/store/useWorkbenchStore";
import {
  collectUnifiedNeedsYou,
  ownerLookup,
  requestIdentity,
  type AnswerDraft,
} from "./needsYou.logic";

export function useNeedsYou() {
  const permissions = useWorkbenchStore((s) => s.permissions);
  const questions = useWorkbenchStore((s) => s.questions);
  const threads = useWorkbenchStore((s) => s.threads);
  const host = useWorkbenchStore((s) => s.activeNodeId);
  const needsYou = useV2Store((s) => s.needsYou);
  return useMemo(() => {
    const owner = ownerLookup(threads);
    return collectUnifiedNeedsYou({ permissions, questions, needsYou, threads })
      .filter((item) => item.kind !== "alert" || item.alertKind !== "blocked")
      .map((item) => ({
        key: requestIdentity(host, item),
        item,
        owner: owner(item.threadId),
      }));
  }, [host, permissions, questions, needsYou, threads]);
}

export function useInbox(entries: ReturnType<typeof useNeedsYou>) {
  const host = useWorkbenchStore((s) => s.activeNodeId);
  const routes = useAttention((s) => s.items);
  return useMemo(
    () => summarizeInbox(host, entries, routes),
    [host, entries, routes],
  );
}

export const blankAnswer: AnswerDraft = {
  picks: Object.create(null),
  custom: Object.create(null),
  reason: "",
  denying: false,
};

type Navigation = {
  drafts: Record<string, AnswerDraft>;
  focus: Record<string, { key: string; collapsed: boolean }>;
  back: {
    host: string;
    fromHost: string;
    from: string;
    to: string;
    active: string | null;
    tab: import("@/store/useWorkbenchStore").MobileTab;
    workspace: import("@/store/useWorkbenchStore").WorkspaceView;
  } | null;
  setDraft: (key: string, patch: Partial<AnswerDraft>) => void;
  select: (scope: string, key: string, collapsed?: boolean) => void;
  forget: (keys: readonly string[]) => void;
};

// Keep unfinished answers across in-app navigation, never persist them to disk,
// include them in chat drafts, or restore them to a different device.
export const useDecisionState = create<Navigation>((set) => ({
  drafts: {},
  focus: {},
  back: null,
  setDraft: (key, patch) =>
    set((s) => ({
      drafts: {
        ...s.drafts,
        [key]: { ...(s.drafts[key] ?? blankAnswer), ...patch },
      },
    })),
  select: (scope, key, collapsed = false) =>
    set((s) => ({
      focus: { ...s.focus, [scope]: { key, collapsed } },
    })),
  forget: (keys) =>
    set((s) => {
      const dead = new Set(keys);
      const drafts = Object.fromEntries(
        Object.entries(s.drafts).filter(([key]) => !dead.has(key)),
      );
      const focus = Object.fromEntries(
        Object.entries(s.focus).filter(([, v]) => !dead.has(v.key)),
      );
      return { drafts, focus };
    }),
}));
