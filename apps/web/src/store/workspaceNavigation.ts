import { create } from "zustand";
import type { SwarmBoardPostKind, SwarmSession } from "@prism-rover/protocol";
import type { RoverTransport } from "@/transport";

export type BoardDraft = Readonly<{ text: string; kind: SwarmBoardPostKind }>;
type BoardState = { draft?: BoardDraft; sending?: BoardDraft };

export const emptyBoard: BoardDraft = Object.freeze({ text: "", kind: "post" });

interface WorkspaceNavigation {
  bot: string | null;
  selectBot: (id: string | null) => void;
  focus: { id: string };
  selectSwarm: (id: string) => void;
  sessions: SwarmSession[];
  setSessions: (
    list: SwarmSession[] | ((prev: SwarmSession[]) => SwarmSession[]),
  ) => void;
  loading: boolean;
  boards: ReadonlyMap<string, BoardState>;
  edit: (id: string, update: Partial<BoardDraft>) => void;
  claim: (id: string) => BoardDraft | undefined;
  settle: (id: string, sent: BoardDraft, ok: boolean) => void;
}

function buildStore() {
  return create<WorkspaceNavigation>((set, get) => ({
    bot: null,
    selectBot: (bot) => set({ bot }),
    focus: { id: "" },
    selectSwarm: (id) => {
      if (id !== get().focus.id) set({ focus: { id } });
    },
    sessions: [],
    setSessions: (change) =>
      set((s) => ({
        sessions: typeof change === "function" ? change(s.sessions) : change,
      })),
    loading: false,
    boards: new Map(),
    edit: (id, update) =>
      set((s) => {
        if (!id || s.focus.id !== id) return s;
        const board = s.boards.get(id);
        const draft = { ...(board?.draft ?? emptyBoard), ...update };
        return { boards: new Map(s.boards).set(id, { ...board, draft }) };
      }),
    claim: (id) => {
      const { focus, boards } = get();
      const state = boards.get(id);
      if (!id || focus.id !== id || !state?.draft?.text.trim() || state.sending)
        return;
      set({
        boards: new Map(boards).set(id, { ...state, sending: state.draft }),
      });
      return state.draft;
    },
    settle: (id, sent, ok) =>
      set((s) => {
        const state = s.boards.get(id);
        if (state?.sending !== sent) return s;
        const boards = new Map(s.boards);
        // A late response must not wipe the next draft, even if its text matches.
        if (ok && state.draft === sent) boards.delete(id);
        else boards.set(id, { draft: state.draft });
        return { boards };
      }),
  }));
}

// bindHost issues a distinct transport for each host selection. Retain drafts
// across panel remounts only in that live scope, never in global storage.
const hosts = new WeakMap<RoverTransport, ReturnType<typeof buildStore>>();
export function workspaceNavigation(transport: RoverTransport) {
  let store = hosts.get(transport);
  if (!store) {
    store = buildStore();
    hosts.set(transport, store);
  }
  return store;
}
