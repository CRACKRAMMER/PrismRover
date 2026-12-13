import { create } from "zustand";
import type {
  AgentProvider,
  ApiProfile,
  ApiProfileProtocol,
  Checkpoint,
  ContextAttachment,
  CoordDevice,
  CoordPairingToken,
  GitDiffResult,
  GitStatusResult,
  InlineDiffCommentInput,
  PermissionDecision,
  PermissionPolicy,
  PermissionRequest,
  PortForward,
  PtySession,
  Repository,
  SshTargetConfig,
  Thread,
  ThreadEvent,
  ThreadViewMode,
  Worktree,
} from "@prism-rover/protocol";
import { translate, type I18nKey, type Locale } from "@/i18n";
import { platform, type NetworkDiagnosis } from "@/platform";
import {
  LiveRoverTransport,
  MockRoverTransport,
  WsRoverTransport,
  capturePairingToken,
  type AddNodeRequest,
  type ConnectionState,
  type RoverTransport,
  type TargetNode,
  type TransportKind,
} from "@/transport";

export type LayoutMode = "split" | "focus" | "inspector";
export type InspectorTab = "diff" | "files" | "pty" | "ports";
export type MobileTab = "chat" | "diff" | "pty";
export type DiffViewMode = "unified" | "split";
export type DiffScope = "unstaged" | "staged" | "base";
export type SettingsTab = "coord" | "profiles" | "ssh";

export interface ToastMessage {
  id: number;
  kind: "info" | "success" | "error";
  text: string;
}

interface WorkbenchState {
  // Transport & Connection
  transportKind: TransportKind;
  transport: RoverTransport;
  connectionState: ConnectionState;
  booting: boolean;

  // i18n
  locale: Locale;

  // Domain Data
  nodes: TargetNode[];
  activeNodeId: string | null;
  repos: Repository[];
  worktrees: Worktree[];
  threads: Thread[];
  activeWorktreeId: string | null;
  activeThreadId: string | null;
  threadEvents: Record<string, ThreadEvent[]>;
  streamingDeltas: Record<string, Record<string, string>>;
  checkpoints: Record<string, Checkpoint[]>;
  permissions: PermissionRequest[];
  gitStatus: Record<string, GitStatusResult>;
  gitDiff: Record<string, GitDiffResult>;
  checkpointDiffView: { checkpointId: string; turn: number; summary: string; diff: GitDiffResult } | null;
  ptySessions: PtySession[];
  activePtyId: string | null;
  portForwards: PortForward[];
  activePortId: string | null;

  // SPEC.md §6: API Profiles, Embedded Coord Admin, SSH Lifecycle, Batch Diff Review, Diagnostics
  apiProfiles: ApiProfile[];
  coordUrl: string;
  coordDevices: CoordDevice[];
  sshTargets: SshTargetConfig[];
  queuedComments: InlineDiffCommentInput[];
  diffScope: DiffScope;
  lastDiagnosis: NetworkDiagnosis | null;

  // UI & Layout
  sidebarCollapsed: boolean;
  layoutMode: LayoutMode;
  inspectorWidth: number;
  inspectorTab: InspectorTab;
  diffViewMode: DiffViewMode;
  selectedDiffFile: string | null;
  selectedFilePath: string | null;
  selectedFileLine: number | null;
  mobileTab: MobileTab;
  mobileDrawerOpen: boolean;

  // Modals
  cmdKOpen: boolean;
  addNodeOpen: boolean;
  newWorktreeOpen: boolean;
  nodeManagerOpen: boolean;
  handoffOpen: boolean;
  settingsOpen: boolean;
  settingsTab: SettingsTab;
  diagnosticsOpen: boolean;

  toast: ToastMessage | null;

  // Lifecycle & Transport Actions
  boot: () => Promise<void>;
  switchTransport: (kind: TransportKind) => Promise<void>;
  refreshAll: () => Promise<void>;
  refreshWorktreeGit: (worktreeId: string) => Promise<void>;
  loadThread: (threadId: string) => Promise<void>;

  // Selection & UI Actions
  setLocale: (locale: Locale) => void;
  toggleLocale: () => void;
  selectNode: (nodeId: string) => void;
  selectThread: (threadId: string) => Promise<void>;
  selectWorktree: (worktreeId: string) => Promise<void>;
  setSidebarCollapsed: (v: boolean) => void;
  setLayoutMode: (mode: LayoutMode) => void;
  setInspectorWidth: (w: number) => void;
  setInspectorTab: (tab: InspectorTab) => void;
  setDiffViewMode: (m: DiffViewMode) => void;
  setSelectedDiffFile: (path: string | null) => void;
  openFileInEditor: (path: string, line?: number) => void;
  setActivePtyId: (id: string | null) => void;
  setActivePortId: (id: string | null) => void;
  setMobileTab: (tab: MobileTab) => void;
  setMobileDrawerOpen: (open: boolean) => void;
  setModal: (
    name:
      | "cmdKOpen"
      | "addNodeOpen"
      | "newWorktreeOpen"
      | "nodeManagerOpen"
      | "handoffOpen"
      | "settingsOpen"
      | "diagnosticsOpen",
    open: boolean,
  ) => void;
  openSettings: (tab?: SettingsTab) => void;
  setSettingsTab: (tab: SettingsTab) => void;
  setDiffScope: (scope: DiffScope) => void;
  queueInlineComment: (comment: InlineDiffCommentInput) => void;
  removeQueuedComment: (index: number) => void;
  clearQueuedComments: () => void;
  flushQueuedComments: () => Promise<void>;
  refreshApiProfiles: () => Promise<void>;
  upsertApiProfile: (params: {
    id?: string;
    name: string;
    protocol: ApiProfileProtocol;
    baseUrl: string;
    apiKey?: string;
    model: string;
    maxTokens?: number;
    contextWindow?: number;
    cliPassthrough?: boolean;
  }) => Promise<void>;
  deleteApiProfile: (id: string) => Promise<void>;
  testApiProfile: (id: string) => Promise<{ ok: boolean; rttMs: number; statusCode: number; message: string }>;
  setCoordUrl: (url: string) => void;
  refreshCoordDevices: () => Promise<void>;
  createPairingToken: (role: "host" | "client") => Promise<CoordPairingToken>;
  revokeCoordDevice: (deviceId: string) => Promise<void>;
  refreshSshTargets: () => Promise<void>;
  manageRemoteSsh: (targetId: string, action: "status" | "upgrade" | "stop" | "clean") => Promise<string>;
  runNetworkDiagnostics: (stunAddr?: string) => Promise<NetworkDiagnosis>;
  showToast: (text: string, kind?: ToastMessage["kind"]) => void;
  clearToast: () => void;

  // Domain RPC Actions
  sendPrompt: (text: string, mode: "plan" | "execute", attachments?: ContextAttachment[]) => Promise<void>;
  cancelTurn: () => Promise<void>;
  resolvePermission: (permissionId: string, decision: PermissionDecision, reason?: string) => Promise<void>;
  setThreadViewMode: (threadId: string, viewMode: ThreadViewMode) => Promise<void>;
  setThreadPolicy: (threadId: string, policy: PermissionPolicy) => Promise<void>;
  handoffThread: (threadId: string, toProvider: AgentProvider, toModel?: string, instructions?: string) => Promise<void>;
  sendInlineComment: (params: {
    filePath: string;
    side: "old" | "new";
    lineStart: number;
    lineEnd: number;
    codeSnippet: string;
    comment: string;
  }) => Promise<void>;
  viewCheckpointDiff: (checkpoint: Checkpoint) => Promise<void>;
  clearCheckpointDiff: () => void;
  rollbackCheckpoint: (threadId: string, checkpointId: string) => Promise<void>;

  // Git Actions
  stageFiles: (worktreeId: string, opts: { paths?: string[]; all?: boolean; unstage?: boolean }) => Promise<void>;
  draftCommitMessage: (worktreeId: string) => Promise<{ subject: string; body: string }>;
  commitChanges: (worktreeId: string, message: string, pushAfter?: boolean) => Promise<void>;

  // Nodes / Worktrees / Threads / PTY / Ports
  addNode: (req: AddNodeRequest) => Promise<string[]>;
  removeNode: (nodeId: string) => Promise<void>;
  createWorktreeAndThread: (opts: {
    repoId: string;
    branch: string;
    baseBranch: string;
    targetId: string;
    provider: AgentProvider;
    policy: PermissionPolicy;
    runSetupCommands: boolean;
  }) => Promise<void>;
  createThread: (worktreeId: string, provider?: AgentProvider) => Promise<void>;
  createPty: (opts?: { worktreeId?: string; targetId?: string; title?: string }) => Promise<PtySession>;
  killPty: (sessionId: string) => Promise<void>;
  forwardPort: (opts: { targetId: string; worktreeId?: string; remotePort: number; localPort?: number; label?: string }) => Promise<void>;
  closePort: (id: string) => Promise<void>;
}

let unsubs: Array<() => void> = [];
let toastTimer: ReturnType<typeof setTimeout> | undefined;
let toastSeq = 0;

function clearSubs() {
  for (const fn of unsubs) fn();
  unsubs = [];
}

function attachTransportListeners(
  transport: RoverTransport,
  get: () => WorkbenchState,
  set: (partial: Partial<WorkbenchState> | ((s: WorkbenchState) => Partial<WorkbenchState>)) => void,
) {
  clearSubs();

  unsubs.push(
    transport.onState((connectionState) => {
      set({ connectionState });
      if (connectionState.phase === "open") {
        void get().refreshAll();
      }
    }),
  );

  unsubs.push(
    transport.onNodes((nodes) => {
      set((s) => ({
        nodes,
        activeNodeId: s.activeNodeId && nodes.some((n) => n.id === s.activeNodeId) ? s.activeNodeId : (nodes[0]?.id ?? null),
      }));
    }),
  );

  if (transport instanceof WsRoverTransport || transport instanceof LiveRoverTransport) {
    unsubs.push(
      transport.onResync(() => {
        void get().refreshAll();
      }),
    );
  }

  unsubs.push(
    transport.on("thread.event", ({ event }) => {
      const tid = event.threadId;
      if (event.kind === "assistant_delta") {
        const { messageId, delta, done } = event.payload;
        set((s) => {
          const curThread = { ...(s.streamingDeltas[tid] ?? {}) };
          if (done) {
            delete curThread[messageId];
          } else {
            curThread[messageId] = (curThread[messageId] ?? "") + delta;
          }
          return { streamingDeltas: { ...s.streamingDeltas, [tid]: curThread } };
        });
        return;
      }

      set((s) => {
        const prev = s.threadEvents[tid] ?? [];
        const exists = prev.some((e) => e.id === event.id);
        const nextEvents = exists ? prev : [...prev, event];
        let nextThreads = s.threads;
        let nextCheckpoints = s.checkpoints;

        if (event.kind === "status_changed") {
          nextThreads = s.threads.map((t) => (t.id === tid ? { ...t, status: event.payload.current, updatedAt: event.timestamp } : t));
        } else if (event.kind === "assistant_message") {
          nextThreads = s.threads.map((t) =>
            t.id === tid
              ? {
                  ...t,
                  inputTokens: t.inputTokens + (event.payload.inputTokens ?? 0),
                  outputTokens: t.outputTokens + (event.payload.outputTokens ?? 0),
                  updatedAt: event.timestamp,
                }
              : t,
          );
        } else if (event.kind === "handoff") {
          nextThreads = s.threads.map((t) =>
            t.id === tid
              ? { ...t, provider: event.payload.toProvider, model: event.payload.toModel ?? t.model, updatedAt: event.timestamp }
              : t,
          );
        } else if (event.kind === "checkpoint") {
          const prevCps = s.checkpoints[tid] ?? [];
          if (!prevCps.some((c) => c.id === event.payload.checkpoint.id)) {
            nextCheckpoints = { ...s.checkpoints, [tid]: [...prevCps, event.payload.checkpoint] };
          }
        }

        return {
          threadEvents: { ...s.threadEvents, [tid]: nextEvents },
          threads: nextThreads,
          checkpoints: nextCheckpoints,
        };
      });
    }),
  );

  unsubs.push(
    transport.on("permission.requested", ({ permission }) => {
      set((s) => {
        const nextPerms = [...s.permissions.filter((p) => p.id !== permission.id), permission];
        const pendingCount = nextPerms.filter((p) => p.status === "pending").length;
        void platform.updateTrayPendingCount(pendingCount);
        return { permissions: nextPerms };
      });
      void platform.notify("PrismRover · 等待审批", `${permission.title}: ${permission.command ?? permission.filePath ?? ""}`);
    }),
  );

  unsubs.push(
    transport.on("permission.resolved", ({ permission }) => {
      set((s) => {
        const nextPerms = s.permissions.map((p) => (p.id === permission.id ? permission : p));
        const pendingCount = nextPerms.filter((p) => p.status === "pending").length;
        void platform.updateTrayPendingCount(pendingCount);
        return {
          permissions: nextPerms,
          threadEvents: {
            ...s.threadEvents,
            [permission.threadId]: (s.threadEvents[permission.threadId] ?? []).map((e) =>
              e.kind === "permission_requested" && e.payload.permission.id === permission.id
                ? { ...e, payload: { permission } }
                : e,
            ),
          },
        };
      });
    }),
  );

  unsubs.push(
    transport.on("fs.changed", ({ worktreeId }) => {
      void get().refreshWorktreeGit(worktreeId);
    }),
  );

  unsubs.push(
    transport.on("pty.exit", ({ sessionId, exitCode, exitedAt }) => {
      set((s) => ({
        ptySessions: s.ptySessions.map((p) => (p.id === sessionId ? { ...p, status: "exited", exitCode, exitedAt } : p)),
      }));
    }),
  );
}

const initialTransport = new MockRoverTransport();

export const useWorkbenchStore = create<WorkbenchState>((set, get) => ({
  transportKind: "mock",
  transport: initialTransport,
  connectionState: initialTransport.getState(),
  booting: true,

  locale: (typeof localStorage !== "undefined" && (localStorage.getItem("prismrover.locale") as Locale)) || "zh",

  nodes: [],
  activeNodeId: null,
  repos: [],
  worktrees: [],
  threads: [],
  activeWorktreeId: null,
  activeThreadId: null,
  threadEvents: {},
  streamingDeltas: {},
  checkpoints: {},
  permissions: [],
  gitStatus: {},
  gitDiff: {},
  checkpointDiffView: null,
  ptySessions: [],
  activePtyId: null,
  portForwards: [],
  activePortId: null,
  apiProfiles: [],
  coordUrl: (typeof localStorage !== "undefined" && localStorage.getItem("prismrover.coordUrl")) || "https://coord.example.com",
  coordDevices: [],
  sshTargets: [],
  queuedComments: [],
  diffScope: "base",
  lastDiagnosis: null,

  sidebarCollapsed: false,
  layoutMode: "split",
  inspectorWidth: 460,
  inspectorTab: "diff",
  diffViewMode: "unified",
  selectedDiffFile: null,
  selectedFilePath: null,
  selectedFileLine: null,
  mobileTab: "chat",
  mobileDrawerOpen: false,

  cmdKOpen: false,
  addNodeOpen: false,
  newWorktreeOpen: false,
  nodeManagerOpen: false,
  handoffOpen: false,
  settingsOpen: false,
  settingsTab: "coord",
  diagnosticsOpen: false,
  toast: null,

  boot: async () => {
    const paired = await capturePairingToken();
    const savedKind = localStorage.getItem("prismrover.transport") as TransportKind | null;
    const urlMode = new URLSearchParams(window.location.search).get("mode") as TransportKind | null;
    const kind: TransportKind = urlMode === "live" || urlMode === "mock" ? urlMode : paired ? "live" : savedKind ?? "mock";
    await get().switchTransport(kind);
    set({ booting: false });
  },

  switchTransport: async (kind) => {
    const prev = get().transport;
    clearSubs();
    prev.disconnect();

    const transport: RoverTransport = kind === "live" ? new LiveRoverTransport() : new MockRoverTransport();
    localStorage.setItem("prismrover.transport", kind);
    set({
      transportKind: kind,
      transport,
      connectionState: transport.getState(),
      nodes: transport.listNodes(),
      repos: [],
      worktrees: [],
      threads: [],
      threadEvents: {},
      streamingDeltas: {},
      checkpoints: {},
      permissions: [],
      gitStatus: {},
      gitDiff: {},
      checkpointDiffView: null,
      ptySessions: [],
      activePtyId: null,
      portForwards: [],
      activePortId: null,
      activeThreadId: null,
      activeWorktreeId: null,
      selectedDiffFile: null,
      selectedFilePath: null,
    });
    attachTransportListeners(transport, get, set);
    await transport.connect();
    if (transport.getState().phase === "open") {
      await get().refreshAll();
    }
  },

  refreshAll: async () => {
    const { transport } = get();
    try {
      const [repoRes, wtRes, thRes, permRes, ptyRes, portRes] = await Promise.all([
        transport.call("repo.list", undefined),
        transport.call("worktree.list", undefined),
        transport.call("thread.list", undefined),
        transport.call("permission.list", { status: "all" }),
        transport.call("pty.list", undefined),
        transport.call("port.list", undefined),
      ]);
      const nodes = transport.listNodes();
      const threads = thRes.threads;
      const worktrees = wtRes.worktrees;
      const prevThread = get().activeThreadId;
      const activeThread = threads.find((t) => t.id === prevThread) ?? threads[0] ?? null;
      const activeWorktreeId = activeThread?.worktreeId ?? get().activeWorktreeId ?? worktrees[0]?.id ?? null;
      const activeNodeId = activeThread?.targetId ?? get().activeNodeId ?? nodes[0]?.id ?? null;
      const activePtyId =
        get().activePtyId && ptyRes.sessions.some((p) => p.id === get().activePtyId)
          ? get().activePtyId
          : (ptyRes.sessions[0]?.id ?? null);
      const activePortId =
        get().activePortId && portRes.forwards.some((p) => p.id === get().activePortId)
          ? get().activePortId
          : (portRes.forwards[0]?.id ?? null);

      set({
        nodes,
        activeNodeId,
        repos: repoRes.repositories,
        worktrees,
        threads,
        activeThreadId: activeThread?.id ?? null,
        activeWorktreeId,
        permissions: permRes.permissions,
        ptySessions: ptyRes.sessions,
        activePtyId,
        portForwards: portRes.forwards,
        activePortId,
      });
      void platform.updateTrayPendingCount(permRes.permissions.filter((p) => p.status === "pending").length);
      void get().refreshApiProfiles();
      void get().refreshSshTargets();
      void get().refreshCoordDevices();

      if (activeThread) await get().loadThread(activeThread.id);
      if (activeWorktreeId) await get().refreshWorktreeGit(activeWorktreeId);
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  refreshWorktreeGit: async (worktreeId) => {
    const { transport, diffScope } = get();
    try {
      const stagedFilter = diffScope === "staged" ? true : diffScope === "unstaged" ? false : undefined;
      const [status, diff, wtRes, thRes] = await Promise.all([
        transport.call("git.status", { worktreeId }),
        transport.call("git.diff", { worktreeId, staged: stagedFilter }),
        transport.call("worktree.list", undefined),
        transport.call("thread.list", undefined),
      ]);
      set((s) => {
        const curSel = s.selectedDiffFile;
        const stillExists = curSel && diff.files.some((f) => f.path === curSel);
        return {
          gitStatus: { ...s.gitStatus, [worktreeId]: status },
          gitDiff: { ...s.gitDiff, [worktreeId]: diff },
          worktrees: wtRes.worktrees,
          threads: thRes.threads,
          selectedDiffFile: stillExists ? curSel : (diff.files[0]?.path ?? null),
        };
      });
    } catch {
      /* worktree may have been removed or daemon offline */
    }
  },

  loadThread: async (threadId) => {
    const { transport } = get();
    const res = await transport.call("thread.get", { threadId });
    set((s) => ({
      threads: s.threads.map((t) => (t.id === threadId ? res.thread : t)),
      threadEvents: { ...s.threadEvents, [threadId]: res.events },
      checkpoints: { ...s.checkpoints, [threadId]: res.checkpoints },
    }));
  },

  setLocale: (locale) => {
    localStorage.setItem("prismrover.locale", locale);
    document.documentElement.lang = locale === "zh" ? "zh-CN" : "en";
    set({ locale });
  },

  toggleLocale: () => {
    get().setLocale(get().locale === "zh" ? "en" : "zh");
  },

  selectNode: (nodeId) => {
    const { threads, worktrees } = get();
    set({ activeNodeId: nodeId });
    const matchThread = threads.find((t) => t.targetId === nodeId);
    if (matchThread) {
      void get().selectThread(matchThread.id);
      return;
    }
    const matchWt = worktrees.find((w) => w.targetId === nodeId);
    if (matchWt) void get().selectWorktree(matchWt.id);
  },

  selectThread: async (threadId) => {
    const t = get().threads.find((x) => x.id === threadId);
    if (!t) return;
    set({
      activeThreadId: threadId,
      activeWorktreeId: t.worktreeId,
      activeNodeId: t.targetId,
      checkpointDiffView: null,
      mobileDrawerOpen: false,
    });
    await Promise.all([get().loadThread(threadId), get().refreshWorktreeGit(t.worktreeId)]);
  },

  selectWorktree: async (worktreeId) => {
    const w = get().worktrees.find((x) => x.id === worktreeId);
    if (!w) return;
    const t = get().threads.find((x) => x.worktreeId === worktreeId);
    set({
      activeWorktreeId: worktreeId,
      activeNodeId: w.targetId,
      activeThreadId: t?.id ?? null,
      checkpointDiffView: null,
      mobileDrawerOpen: false,
    });
    await get().refreshWorktreeGit(worktreeId);
    if (t) await get().loadThread(t.id);
  },

  setSidebarCollapsed: (sidebarCollapsed) => set({ sidebarCollapsed }),
  setLayoutMode: (layoutMode) => set({ layoutMode }),
  setInspectorWidth: (inspectorWidth) => set({ inspectorWidth: Math.min(780, Math.max(320, inspectorWidth)) }),
  setInspectorTab: (inspectorTab) => set({ inspectorTab }),
  setDiffViewMode: (diffViewMode) => set({ diffViewMode }),
  setSelectedDiffFile: (selectedDiffFile) => set({ selectedDiffFile }),
  openFileInEditor: (path, line) =>
    set({
      selectedFilePath: path,
      selectedFileLine: line ?? null,
      inspectorTab: "files",
      layoutMode: get().layoutMode === "focus" ? "split" : get().layoutMode,
    }),
  setActivePtyId: (activePtyId) => set({ activePtyId }),
  setActivePortId: (activePortId) => set({ activePortId }),
  setMobileTab: (mobileTab) => set({ mobileTab }),
  setMobileDrawerOpen: (mobileDrawerOpen) => set({ mobileDrawerOpen }),
  setModal: (name, open) => set({ [name]: open } as Partial<WorkbenchState>),
  openSettings: (tab = "coord") => set({ settingsOpen: true, settingsTab: tab }),
  setSettingsTab: (settingsTab) => set({ settingsTab }),
  setDiffScope: (diffScope) => {
    set({ diffScope, checkpointDiffView: null });
    const wtId = get().activeWorktreeId;
    if (wtId) void get().refreshWorktreeGit(wtId);
  },

  queueInlineComment: (comment) =>
    set((s) => ({
      queuedComments: [...s.queuedComments, comment],
    })),
  removeQueuedComment: (index) =>
    set((s) => ({
      queuedComments: s.queuedComments.filter((_, i) => i !== index),
    })),
  clearQueuedComments: () => set({ queuedComments: [] }),
  flushQueuedComments: async () => {
    const { transport, activeThreadId, activeWorktreeId, queuedComments } = get();
    if (!activeThreadId || !activeWorktreeId || queuedComments.length === 0) return;
    try {
      await transport.call("review.sendInlineComments", {
        threadId: activeThreadId,
        worktreeId: activeWorktreeId,
        comments: queuedComments,
      });
      set({ queuedComments: [], checkpointDiffView: null });
      get().showToast(
        get().locale === "zh"
          ? `已批量发送 ${queuedComments.length} 条行内批注给 Agent`
          : `Sent ${queuedComments.length} inline review comments to agent`,
        "success",
      );
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  refreshApiProfiles: async () => {
    try {
      const res = await get().transport.call("provider.listProfiles", {});
      set({ apiProfiles: res.profiles ?? [] });
    } catch {
      /* daemon may not have profiles yet */
    }
  },
  upsertApiProfile: async (params) => {
    const res = await get().transport.call("provider.upsertProfile", params);
    set((s) => ({
      apiProfiles: [...s.apiProfiles.filter((p) => p.id !== res.profile.id), res.profile],
    }));
    get().showToast(`Profile "${res.profile.name}" saved (0600 host-local)`, "success");
  },
  deleteApiProfile: async (id) => {
    await get().transport.call("provider.deleteProfile", { id });
    set((s) => ({ apiProfiles: s.apiProfiles.filter((p) => p.id !== id) }));
    get().showToast("API Profile deleted", "info");
  },
  testApiProfile: async (id) => {
    return get().transport.call("provider.testProfile", { id });
  },

  setCoordUrl: (coordUrl) => {
    if (typeof localStorage !== "undefined") localStorage.setItem("prismrover.coordUrl", coordUrl);
    set({ coordUrl });
  },
  refreshCoordDevices: async () => {
    try {
      const res = await get().transport.call("coord.device.list", {});
      set({ coordDevices: res.devices ?? [] });
    } catch {
      /* optional in direct-only mode */
    }
  },
  createPairingToken: async (role) => {
    const res = await get().transport.call("coord.token.create", { role, ttlSeconds: 300 });
    return res.pairingToken;
  },
  revokeCoordDevice: async (deviceId) => {
    await get().transport.call("coord.device.revoke", { deviceId });
    set((s) => ({
      coordDevices: s.coordDevices.map((d) => (d.deviceId === deviceId ? { ...d, revoked: true } : d)),
    }));
    get().showToast(`Device ${deviceId} revoked`, "success");
  },

  refreshSshTargets: async () => {
    try {
      const res = await get().transport.call("ssh.listTargets", undefined);
      set({ sshTargets: res.targets ?? [] });
    } catch {
      /* ignore */
    }
  },
  manageRemoteSsh: async (targetId, action) => {
    const res = await get().transport.call("ssh.manageRemote", { targetId, action });
    get().showToast(`SSH ${action}: ${res.output || (res.ok ? "ok" : "failed")}`, res.ok ? "success" : "error");
    await get().refreshSshTargets();
    return res.output;
  },
  runNetworkDiagnostics: async (stunAddr) => {
    const diag = await platform.native.diagnoseNetwork(stunAddr);
    set({ lastDiagnosis: diag });
    return diag;
  },

  showToast: (text, kind = "info") => {
    clearTimeout(toastTimer);
    const id = ++toastSeq;
    set({ toast: { id, kind, text } });
    toastTimer = setTimeout(() => {
      if (get().toast?.id === id) set({ toast: null });
    }, 3600);
  },
  clearToast: () => set({ toast: null }),

  sendPrompt: async (text, mode, attachments) => {
    const { transport, activeThreadId } = get();
    if (!activeThreadId || !text.trim()) return;
    try {
      await transport.call("thread.prompt", { threadId: activeThreadId, text: text.trim(), mode, attachments });
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  cancelTurn: async () => {
    const { transport, activeThreadId } = get();
    if (!activeThreadId) return;
    await transport.call("thread.cancel", { threadId: activeThreadId });
  },

  resolvePermission: async (permissionId, decision, reason) => {
    const { transport } = get();
    try {
      await transport.call("permission.resolve", { permissionId, decision, reason });
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  setThreadViewMode: async (threadId, viewMode) => {
    const { transport } = get();
    try {
      const res = await transport.call("thread.setViewMode", { threadId, viewMode });
      set((s) => ({
        threads: s.threads.map((t) => (t.id === threadId ? res.thread : t)),
      }));
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  setThreadPolicy: async (threadId, policy) => {
    const { transport } = get();
    try {
      const res = await transport.call("thread.setPolicy", { threadId, policy });
      set((s) => ({
        threads: s.threads.map((t) => (t.id === threadId ? res.thread : t)),
      }));
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  handoffThread: async (threadId, toProvider, toModel, instructions) => {
    const { transport } = get();
    try {
      const res = await transport.call("thread.handoff", { threadId, toProvider, toModel, instructions });
      set((s) => ({
        threads: s.threads.map((t) => (t.id === threadId ? res.thread : t)),
        handoffOpen: false,
      }));
      get().showToast(`Handoff → ${toProvider} (${res.thread.model})`, "success");
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  sendInlineComment: async (params) => {
    const { transport, activeThreadId, activeWorktreeId } = get();
    if (!activeThreadId || !activeWorktreeId) return;
    try {
      await transport.call("review.sendInlineComments", {
        threadId: activeThreadId,
        worktreeId: activeWorktreeId,
        comments: [params],
      });
      set({ checkpointDiffView: null });
      get().showToast(get().locale === "zh" ? "行内批注已发送给 Agent" : "Inline comment sent to agent", "success");
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  viewCheckpointDiff: async (checkpoint) => {
    const { transport } = get();
    try {
      const diff = await transport.call("checkpoint.diff", { checkpointId: checkpoint.id });
      set({
        checkpointDiffView: { checkpointId: checkpoint.id, turn: checkpoint.turn, summary: checkpoint.summary, diff },
        inspectorTab: "diff",
        selectedDiffFile: diff.files[0]?.path ?? null,
        layoutMode: get().layoutMode === "focus" ? "split" : get().layoutMode,
        mobileTab: "diff",
      });
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  clearCheckpointDiff: () => {
    const wtId = get().activeWorktreeId;
    const live = wtId ? get().gitDiff[wtId] : undefined;
    set({ checkpointDiffView: null, selectedDiffFile: live?.files[0]?.path ?? null });
  },

  rollbackCheckpoint: async (threadId, checkpointId) => {
    const { transport } = get();
    try {
      const res = await transport.call("checkpoint.rollback", { threadId, checkpointId, truncateConversation: true });
      set({ checkpointDiffView: null });
      await get().loadThread(threadId);
      await get().refreshWorktreeGit(res.checkpoint.worktreeId);
      const permRes = await transport.call("permission.list", { status: "all" });
      set({ permissions: permRes.permissions });
      get().showToast(
        get().locale === "zh"
          ? `已回滚到检查点 (turn ${res.restoredTurn})`
          : `Rolled back to checkpoint (turn ${res.restoredTurn})`,
        "success",
      );
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  stageFiles: async (worktreeId, opts) => {
    const { transport } = get();
    try {
      const status = opts.unstage
        ? await transport.call("git.unstage", { worktreeId, paths: opts.paths, all: opts.all })
        : await transport.call("git.stage", { worktreeId, paths: opts.paths, all: opts.all });
      set((s) => ({ gitStatus: { ...s.gitStatus, [worktreeId]: status } }));
      await get().refreshWorktreeGit(worktreeId);
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  draftCommitMessage: async (worktreeId) => {
    const { transport, threads, activeThreadId } = get();
    const provider = threads.find((t) => t.id === activeThreadId)?.provider;
    return transport.call("git.draftCommit", { worktreeId, provider });
  },

  commitChanges: async (worktreeId, message, pushAfter = false) => {
    const { transport } = get();
    try {
      const c = await transport.call("git.commit", { worktreeId, message });
      if (pushAfter) {
        const p = await transport.call("git.push", { worktreeId, setUpstream: true });
        get().showToast(p.pushed ? `${c.commitSha.slice(0, 7)} · Commit & Push ✓` : p.output, "success");
      } else {
        get().showToast(`${c.commitSha.slice(0, 7)} · Commit ✓`, "success");
      }
      await get().refreshWorktreeGit(worktreeId);
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  addNode: async (req) => {
    const { transport } = get();
    const res = await transport.addNode(req);
    set({ nodes: transport.listNodes(), activeNodeId: res.node.id });
    get().showToast(`${res.node.name} (${res.node.host}) ✓`, "success");
    return res.logs;
  },

  removeNode: async (nodeId) => {
    const { transport } = get();
    try {
      await transport.removeNode(nodeId);
      set({ nodes: transport.listNodes() });
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  createWorktreeAndThread: async ({ repoId, branch, baseBranch, targetId, provider, policy, runSetupCommands }) => {
    const { transport } = get();
    const wtRes = await transport.call("worktree.create", {
      repoId,
      branch,
      baseBranch,
      targetId,
      runSetupCommands,
    });
    const thRes = await transport.call("thread.create", {
      worktreeId: wtRes.worktree.id,
      provider,
      policy,
      title: `${branch}`,
    });
    await get().refreshAll();
    await get().selectThread(thRes.thread.id);
    set({ newWorktreeOpen: false });
    get().showToast(`Worktree ${wtRes.worktree.branch} ✓`, "success");
  },

  createThread: async (worktreeId, provider = "claude_code") => {
    const { transport } = get();
    try {
      const res = await transport.call("thread.create", { worktreeId, provider, policy: "supervised" });
      await get().refreshAll();
      await get().selectThread(res.thread.id);
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  createPty: async (opts) => {
    const { transport, activeWorktreeId, activeNodeId } = get();
    const res = await transport.call("pty.create", {
      worktreeId: opts?.worktreeId ?? activeWorktreeId ?? undefined,
      targetId: opts?.targetId ?? activeNodeId ?? undefined,
      title: opts?.title,
    });
    set((s) => ({
      ptySessions: [...s.ptySessions, res.session],
      activePtyId: res.session.id,
      inspectorTab: "pty",
    }));
    return res.session;
  },

  killPty: async (sessionId) => {
    const { transport } = get();
    await transport.call("pty.kill", { sessionId });
    set((s) => {
      const remaining = s.ptySessions.filter((p) => p.id !== sessionId);
      return {
        ptySessions: remaining,
        activePtyId: s.activePtyId === sessionId ? (remaining[0]?.id ?? null) : s.activePtyId,
      };
    });
  },

  forwardPort: async (opts) => {
    const { transport } = get();
    const res = await transport.call("port.forward", opts);
    set((s) => ({
      portForwards: [...s.portForwards, res.forward],
      activePortId: res.forward.id,
      inspectorTab: "ports",
    }));
    get().showToast(`:${res.forward.remotePort} → localhost:${res.forward.localPort}`, "success");
  },

  closePort: async (id) => {
    const { transport } = get();
    await transport.call("port.unforward", { id });
    set((s) => {
      const next = s.portForwards.filter((p) => p.id !== id);
      return {
        portForwards: next,
        activePortId: s.activePortId === id ? (next[0]?.id ?? null) : s.activePortId,
      };
    });
  },
}));

export function useT() {
  const locale = useWorkbenchStore((s) => s.locale);
  return (key: I18nKey) => translate(locale, key);
}
