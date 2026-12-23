import { create } from "zustand";
import { useWorkbenchStore } from "./useWorkbenchStore";
import { parseBtwCommand } from "@/components/canvas/markdownAndBtw";

export { parseBtwCommand };

interface BtwQuickAskState {
  open: boolean;
  parentThreadId: string | null;
  sideThreadId: string | null;
  quote: string;
  sending: boolean;
  error: string;
  openDraft: (parentThreadId: string, quote?: string) => void;
  ask: (parentThreadId: string, question: string, quote?: string) => Promise<void>;
  pinToRightPane: () => void;
  dismiss: () => void;
}

export const useBtwQuickAsk = create<BtwQuickAskState>((set, get) => ({
  open: false,
  parentThreadId: null,
  sideThreadId: null,
  quote: "",
  sending: false,
  error: "",

  openDraft: (parentThreadId, quote = "") => {
    const prev = get();
    const keepSide =
      prev.parentThreadId === parentThreadId ? prev.sideThreadId : null;
    set({
      open: true,
      parentThreadId,
      sideThreadId: keepSide,
      quote: quote.trim().slice(0, 600),
      error: "",
    });
  },

  ask: async (parentThreadId, rawQuestion, quoteOverride) => {
    const question = rawQuestion.trim();
    const state = get();
    const quote = (quoteOverride ?? state.quote ?? "").trim().slice(0, 600);
    if (!question) {
      state.openDraft(parentThreadId, quote);
      return;
    }

    const wb = useWorkbenchStore.getState();
    if (wb.access === "view") return;

    const existingSide =
      state.parentThreadId === parentThreadId && state.sideThreadId
        ? wb.threads.find((t) => t.id === state.sideThreadId)
        : null;

    set({
      open: true,
      parentThreadId,
      sideThreadId: existingSide?.id ?? null,
      quote: "",
      sending: true,
      error: "",
    });

    try {
      let targetId = existingSide?.id ?? null;
      if (!targetId) {
        const zh = wb.locale === "zh";
        const forked = await wb.forkThread(parentThreadId, undefined, {
          sideChat: true,
          title: zh
            ? `/btw · ${question.slice(0, 26)}`
            : `/btw · ${question.slice(0, 26)}`,
        });
        if (!forked) {
          set({
            sending: false,
            error: zh ? "无法创建快问子会话" : "Could not create /btw side chat",
          });
          return;
        }
        targetId = forked.id;
        set({ sideThreadId: targetId });
      }

      const fullText = quote
        ? `> ${quote.replace(/\n/g, "\n> ")}\n\n${question}`
        : question;

      await wb.transport.call("thread.prompt", {
        threadId: targetId,
        text: fullText,
        mode: "execute",
      });
    } catch (err) {
      set({
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      set({ sending: false });
    }
  },

  pinToRightPane: () => {
    set({ open: false });
    useWorkbenchStore.getState().setInspectorTab("sidechat");
  },

  dismiss: () => set({ open: false, quote: "", error: "" }),
}));
