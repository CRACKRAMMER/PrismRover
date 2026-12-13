import { create } from "zustand";
import type {
  AgentCommandItem,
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
  QuestionRequest,
  Repository,
  SshTargetConfig,
  Thread,
  ThreadEvent,
  ThreadViewMode,
  Worktree,
} from "@prism-rover/protocol";
import { translate, type I18nKey, type Locale } from "@/i18n";
import {
  platform,
  type LocalEnvReport,
  type NetworkDiagnosis,
} from "@/platform";
import {
  applyThemePreference,
  readStoredThemePreference,
  type ThemePreference,
} from "@/theme/useTheme";
import {
  LiveRoverTransport,
  WsRoverTransport,
  capturePairingToken,
  type AddNodeRequest,
  type ConnectionState,
  type RoverTransport,
  type TargetNode,
} from "@/transport";

export type LayoutMode = "split" | "focus" | "inspector";
export type InspectorTab = "diff" | "files" | "pty" | "ports";
export type MobileTab = "chat" | "diff" | "pty";
export type DiffViewMode = "unified" | "split";
export type DiffScope = "unstaged" | "staged" | "base";
export type SettingsTab = "general" | "profiles" | "coord" | "ssh";

export interface ToastMessage {
  id: number;
  kind: "info" | "success" | "error";
  text: string;
}

const PREFIX_STORAGE_KEY = "prismrover.workbenchPrefix";

function readStoredPrefix(): string {
  if (typeof localStorage === "undefined") return "!";
  const raw = localStorage.getItem(PREFIX_STORAGE_KEY)?.trim();
  if (raw && raw.length === 1 && !["/", "@", " "].includes(raw)) return raw;
  return "!";
}

interface WorkbenchState {
  // Transport, Local Environment & Remote Control
  transport: RoverTransport;
  connectionState: ConnectionState;
  booting: boolean;
  localEnv: LocalEnvReport | null;
  probingEnv: boolean;
  remoteControlEnabled: boolean;
  remoteControlBusy: boolean;
  onboardingDismissed: boolean;

  // Appearance, i18n & Workbench Prefix
  locale: Locale;
  themePreference: ThemePreference;
  workbenchPrefix: string;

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
  questions: QuestionRequest[];
  agentCommands: AgentCommandItem[];
  policyRestartBanner: { threadId: string; reason: string } | null;
  gitStatus: Record<string, GitStatusResult>;
  gitDiff: Record<string, GitDiffResult>;
  checkpointDiffView: { checkpointId: string; turn: number; summary: string; diff: GitDiffResult } | null;
  ptySessions: PtySession[];
  activePtyId: string | null;
  portForwards: PortForward[];
  activePortId: string | null;

  // Settings / Coord / Profiles / SSH / Diff
  apiProfiles: ApiProfile[];
  coordUrl: string;
  coordDevices: CoordDevice[];
  sshTargets: SshTargetConfig[];
  queuedComments: InlineDiffCommentInput[];
  diffScope: DiffScope;
  lastDiagnosis: NetworkDiagnosis | null;

  // UI & Layout (Codex-Minimal: Inspector collapsed by default)
  sidebarCollapsed: boolean;
  inspectorOpen: boolean;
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

  // Lifecycle, Local-First & Remote Control Actions
  boot: () => Promise<void>;
  probeLocalEnv: () => Promise<LocalEnvReport>;
  ensureLocalConnection: () => Promise<boolean>;
  openLocalRepository: (repoPath: string, preferredProvider?: AgentProvider) => Promise<void>;
  toggleRemoteControl: (enable: boolean) => Promise<void>;
  setOnboardingDismissed: (v: boolean) => void;
  refreshAll: () => Promise<void>;
  refreshWorktreeGit: (worktreeId: string) => Promise<void>;
  loadThread: (threadId: string) => Promise<void>;

  // Appearance & Preferences
  setLocale: (locale: Locale) => void;
  toggleLocale: () => void;
  setThemePreference: (pref: ThemePreference) => void;
  setWorkbenchPrefix: (prefix: string) => void;

  // Selection & UI Actions
  selectNode: (nodeId: string) => void;
  selectThread: (threadId: string) => Promise<void>;
  selectWorktree: (worktreeId: string) => Promise<void>;
  setSidebarCollapsed: (v: boolean) => void;
  setInspectorOpen: (open: boolean) => void;
  toggleInspectorTab: (tab: InspectorTab) => void;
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

  // Domain RPC Actions (Prompt, Commands, File Index, Questions, Policies)
  sendPrompt: (text: string, mode: "plan" | "execute", attachments?: ContextAttachment[]) => Promise<void>;
  startGrillMe: (topic?: string) => Promise<void>;
  answerQuestion: (questionId: string, answers: Record<string, string[]>, cancelled?: boolean) => Promise<void>;
  refreshAgentCommands: () => Promise<void>;
  searchWorktreeFiles: (query: string) => Promise<Array<{ path: string; size?: number }>>;
  cancelTurn: () => Promise<void>;
  resolvePermission: (permissionId: string, decision: PermissionDecision, reason?: string) => Promise<void>;
  setThreadViewMode: (threadId: string, viewMode: ThreadViewMode) => Promise<void>;
  setThreadPolicy: (threadId: string, policy: PermissionPolicy) => Promise<void>;
  restartThreadRuntime: (threadId: string) => Promise<void>;
  dismissPolicyRestart: () => void;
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
    transport.on("question.requested", ({ question }) => {
      set((s) => ({
        questions: [...s.questions.filter((q) => q.id !== question.id), question],
      }));
    }),
  );

  unsubs.push(
    transport.on("question.resolved", ({ question }) => {
      set((s) => ({
        questions: s.questions.map((q) => (q.id === question.id ? question : q)),
      }));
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

const initialTransport = new LiveRoverTransport();

export const useWorkbenchStore = create<WorkbenchState>((set, get) => ({
  transport: initialTransport,
  connectionState: initialTransport.getState(),
  booting: true,
  localEnv: null,
  probingEnv: false,
  remoteControlEnabled: false,
  remoteControlBusy: false,
  onboardingDismissed: true,

  locale: (typeof localStorage !== "undefined" && (localStorage.getItem("prismrover.locale") as Locale)) || "zh",
  themePreference: readStoredThemePreference(),
  workbenchPrefix: readStoredPrefix(),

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
  questions: [],
  agentCommands: [],
  policyRestartBanner: null,
  gitStatus: {},
  gitDiff: {},
  checkpointDiffView: null,
  ptySessions: [],
  activePtyId: null,
  portForwards: [],
  activePortId: null,
  apiProfiles: [],
  coordUrl: (typeof localStorage !== "undefined" && localStorage.getItem("prismrover.coordUrl")) || "",
  coordDevices: [],
  sshTargets: [],
  queuedComments: [],
  diffScope: "base",
  lastDiagnosis: null,

  sidebarCollapsed: false,
  inspectorOpen: false,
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
  settingsTab: "general",
  diagnosticsOpen: false,
  toast: null,

  boot: async () => {
    applyThemePreference(get().themePreference);
    attachTransportListeners(get().transport, get, set);
    const paired = await capturePairingToken();
    const env = await get().probeLocalEnv();

    // Auto-connect if:
    // 1. User passed a pairing URL, OR
    // 2. A local/remote proverd is ALREADY running, OR
    // 3. A previously configured remote host URL exists in secure storage.
    const savedRemoteUrl = await platform.secureStore.get("live_primary_url");
    if (paired || env.daemon.running || (savedRemoteUrl && !savedRemoteUrl.includes("127.0.0.1"))) {
      try {
        await get().transport.connect(
          env.daemon.running && env.daemon.localUrl
            ? { url: env.daemon.localUrl, token: env.daemon.authToken }
            : undefined,
        );
        if (get().transport.getState().phase === "open") {
          await get().refreshAll();
        }
      } catch {
        // Stay cleanly on Onboarding without noisy modal errors on first run.
      }
    }
    set({ booting: false });
  },

  probeLocalEnv: async () => {
    set({ probingEnv: true });
    try {
      const env = await platform.native.probeLocalEnv();
      set({
        localEnv: env,
        remoteControlEnabled: env.daemon.remoteEnabled,
        probingEnv: false,
      });
      return env;
    } catch {
      set({ probingEnv: false });
      return (
        get().localEnv ?? {
          platform: "unknown",
          supportsLocal: !platform.isMobileOS,
          git: { installed: false, configured: false },
          codex: { installed: false, configured: false },
          claude: { installed: false, configured: false },
          daemon: { binaryFound: false, running: false, remoteEnabled: false, mode: "off" },
          detectedRepos: [],
          recommendationCodes: [],
        }
      );
    }
  },

  ensureLocalConnection: async () => {
    if (get().transport.getState().phase === "open") return true;
    const env = await get().probeLocalEnv();
    if (env.daemon.running && env.daemon.localUrl) {
      await get().transport.connect({ url: env.daemon.localUrl, token: env.daemon.authToken });
      return get().transport.getState().phase === "open";
    }
    if (!env.supportsLocal) return false;
    // Start strictly loopback-only private local engine (zero exposed ports when remote control is OFF).
    const status = await platform.native.localEngineStart(get().remoteControlEnabled, get().coordUrl || undefined);
    set((s) => ({
      localEnv: s.localEnv ? { ...s.localEnv, daemon: status } : s.localEnv,
      remoteControlEnabled: status.remoteEnabled,
    }));
    if (status.localUrl) {
      await get().transport.connect({ url: status.localUrl, token: status.authToken });
    }
    return get().transport.getState().phase === "open";
  },

  openLocalRepository: async (repoPath, preferredProvider) => {
    const clean = repoPath.trim();
    if (!clean) return;
    try {
      const ok = await get().ensureLocalConnection();
      if (!ok) {
        get().showToast(
          get().locale === "zh"
            ? "未找到本机 proverd 引擎，请将其放至 PATH 或 ~/.prover/bin 后重试"
            : "Local proverd engine binary not found in PATH or ~/.prover/bin",
          "error",
        );
        return;
      }
      const { transport, localEnv } = get();
      const repoRes = await transport.call("repo.add", { path: clean });
      await get().refreshAll();
      const mainWt =
        get().worktrees.find((w) => w.repoId === repoRes.repository.id && w.isMain) ??
        get().worktrees.find((w) => w.repoId === repoRes.repository.id);
      if (mainWt) {
        const existingTh = get().threads.find((t) => t.worktreeId === mainWt.id);
        if (existingTh) {
          await get().selectThread(existingTh.id);
        } else {
          const provider: AgentProvider =
            preferredProvider ??
            (localEnv?.codex.installed
              ? "codex"
              : localEnv?.claude.installed
                ? "claude_code"
                : "api");
          await get().createThread(mainWt.id, provider);
        }
      }
      set({ onboardingDismissed: true });
      get().showToast(`${repoRes.repository.name} ✓`, "success");
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  toggleRemoteControl: async (enable) => {
    set({ remoteControlBusy: true });
    try {
      if (enable) {
        const status = await platform.native.localEngineStart(true, get().coordUrl || undefined);
        set((s) => ({
          remoteControlEnabled: true,
          localEnv: s.localEnv ? { ...s.localEnv, daemon: status } : s.localEnv,
        }));
        if (status.localUrl) {
          get().transport.disconnect();
          attachTransportListeners(get().transport, get, set);
          await get().transport.connect({ url: status.localUrl, token: status.authToken });
          await get().refreshAll();
        }
        get().showToast(
          get().locale === "zh" ? "远程控制已开启（LAN / Tailscale / P2P 可直连）" : "Remote Control enabled",
          "success",
        );
      } else {
        await platform.native.localEngineStop();
        set({ remoteControlEnabled: false });
        // If user has open repos, seamlessly switch back to strictly loopback-only local engine.
        if (get().repos.length > 0) {
          const status = await platform.native.localEngineStart(false);
          set((s) => ({ localEnv: s.localEnv ? { ...s.localEnv, daemon: status } : s.localEnv }));
          if (status.localUrl) {
            get().transport.disconnect();
            attachTransportListeners(get().transport, get, set);
            await get().transport.connect({ url: status.localUrl, token: status.authToken });
          }
        } else {
          get().transport.disconnect();
          await get().probeLocalEnv();
        }
        get().showToast(
          get().locale === "zh" ? "远程控制已关闭（仅本机模式，零对外端口）" : "Remote Control disabled (local only)",
          "info",
        );
      }
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      set({ remoteControlBusy: false });
    }
  },

  setOnboardingDismissed: (onboardingDismissed) => set({ onboardingDismissed }),

  refreshAll: async () => {
    const { transport } = get();
    if (transport.getState().phase !== "open") return;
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

      if (activeThread) {
        await get().loadThread(activeThread.id);
        void get().refreshAgentCommands();
      }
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
      questions: [
        ...s.questions.filter((q) => q.threadId !== threadId),
        ...(res.pendingQuestions ?? []),
      ],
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

  setThemePreference: (themePreference) => {
    applyThemePreference(themePreference);
    set({ themePreference });
  },

  setWorkbenchPrefix: (prefix) => {
    const clean = prefix.trim().slice(0, 1);
    if (!clean || clean === "/" || clean === "@") return;
    if (typeof localStorage !== "undefined") localStorage.setItem(PREFIX_STORAGE_KEY, clean);
    set({ workbenchPrefix: clean });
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
      onboardingDismissed: true,
    });
    await Promise.all([get().loadThread(threadId), get().refreshWorktreeGit(t.worktreeId)]);
    void get().refreshAgentCommands();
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
      onboardingDismissed: true,
    });
    await get().refreshWorktreeGit(worktreeId);
    if (t) {
      await get().loadThread(t.id);
      void get().refreshAgentCommands();
    }
  },

  setSidebarCollapsed: (sidebarCollapsed) => set({ sidebarCollapsed }),
  setInspectorOpen: (inspectorOpen) => set({ inspectorOpen }),
  toggleInspectorTab: (tab) =>
    set((s) => {
      if (s.inspectorOpen && s.inspectorTab === tab) {
        return { inspectorOpen: false };
      }
      return { inspectorOpen: true, inspectorTab: tab };
    }),
  setLayoutMode: (layoutMode) =>
    set({ layoutMode, inspectorOpen: layoutMode !== "focus" }),
  setInspectorWidth: (inspectorWidth) => set({ inspectorWidth: Math.min(780, Math.max(320, inspectorWidth)) }),
  setInspectorTab: (inspectorTab) => set({ inspectorTab, inspectorOpen: true }),
  setDiffViewMode: (diffViewMode) => set({ diffViewMode }),
  setSelectedDiffFile: (selectedDiffFile) => set({ selectedDiffFile }),
  openFileInEditor: (path, line) =>
    set({
      selectedFilePath: path,
      selectedFileLine: line ?? null,
      inspectorTab: "files",
      inspectorOpen: true,
    }),
  setActivePtyId: (activePtyId) => set({ activePtyId }),
  setActivePortId: (activePortId) => set({ activePortId }),
  setMobileTab: (mobileTab) => set({ mobileTab }),
  setMobileDrawerOpen: (mobileDrawerOpen) => set({ mobileDrawerOpen }),
  setModal: (name, open) => set({ [name]: open } as Partial<WorkbenchState>),
  openSettings: (tab = "general") => set({ settingsOpen: true, settingsTab: tab }),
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
      /* daemon not yet connected */
    }
  },
  upsertApiProfile: async (params) => {
    await get().ensureLocalConnection();
    const res = await get().transport.call("provider.upsertProfile", params);
    set((s) => ({
      apiProfiles: [...s.apiProfiles.filter((p) => p.id !== res.profile.id), res.profile],
    }));
    get().showToast(`Profile "${res.profile.name}" saved (0600)`, "success");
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

  startGrillMe: async (topic) => {
    const { activeThreadId, locale } = get();
    if (!activeThreadId) return;
    const focus = topic?.trim()
      ? topic.trim()
      : locale === "zh"
        ? "当前任务需求与设计方案"
        : "the current task and architecture decisions";
    const instruction = [
      `Enter interactive Grill-Me interview mode about: ${focus}.`,
      "Ask ONE focused, high-leverage design question at a time until every ambiguity is resolved. Include your recommended option.",
      "Format EVERY question as a fenced ```prover-question JSON block at the end of your reply so PrismRover renders it in the bottom choice sheet:",
      "```prover-question",
      '{"title":"Grill-Me","stepIndex":1,"totalSteps":4,"prompt":"Your concise question?","context":"Optional brief trade-off context","multiSelect":false,"allowCustom":true,"options":[{"id":"a","label":"Recommended option","recommended":true},{"id":"b","label":"Alternative option"}]}',
      "```",
    ].join("\n");
    await get().sendPrompt(instruction, "plan");
  },

  answerQuestion: async (questionId, answers, cancelled = false) => {
    const { transport } = get();
    try {
      const res = await transport.call("question.answer", { questionId, answers, cancelled });
      set((s) => ({
        questions: s.questions.map((q) => (q.id === questionId ? res.question : q)),
      }));
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  refreshAgentCommands: async () => {
    const { transport, threads, activeThreadId, activeWorktreeId } = get();
    if (transport.getState().phase !== "open") return;
    const thread = threads.find((t) => t.id === activeThreadId);
    const provider = thread?.provider ?? "codex";
    const worktreeId = thread?.worktreeId ?? activeWorktreeId ?? undefined;
    try {
      const res = await transport.call("agent.listCommands", { worktreeId, provider });
      set({ agentCommands: res.commands ?? [] });
    } catch {
      /* daemon may not support listCommands yet */
    }
  },

  searchWorktreeFiles: async (query) => {
    const { transport, activeWorktreeId } = get();
    if (!activeWorktreeId || transport.getState().phase !== "open") return [];
    try {
      const res = await transport.call("fs.searchFiles", {
        worktreeId: activeWorktreeId,
        query,
        limit: 40,
      });
      return res.files ?? [];
    } catch {
      return [];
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
        policyRestartBanner: res.restartRecommended
          ? { threadId, reason: res.restartReason || "Restart CLI session to apply new sandbox flags." }
          : s.policyRestartBanner?.threadId === threadId
            ? null
            : s.policyRestartBanner,
      }));
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  restartThreadRuntime: async (threadId) => {
    const { transport } = get();
    try {
      const res = await transport.call("thread.restart", { threadId, preserveSummary: true });
      set((s) => ({
        threads: s.threads.map((t) => (t.id === threadId ? res.thread : t)),
        policyRestartBanner: null,
      }));
      get().showToast(
        get().locale === "zh" ? "已使用新访问模式重启并续接上下文" : "Restarted runtime with updated access mode",
        "success",
      );
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  dismissPolicyRestart: () => set({ policyRestartBanner: null }),

  handoffThread: async (threadId, toProvider, toModel, instructions) => {
    const { transport } = get();
    try {
      const res = await transport.call("thread.handoff", { threadId, toProvider, toModel, instructions });
      set((s) => ({
        threads: s.threads.map((t) => (t.id === threadId ? res.thread : t)),
        handoffOpen: false,
      }));
      void get().refreshAgentCommands();
      get().showToast(`Handoff → ${toProvider}${res.thread.model ? ` (${res.thread.model})` : ""}`, "success");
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
        inspectorOpen: true,
        selectedDiffFile: diff.files[0]?.path ?? null,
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
    set({ nodes: transport.listNodes(), activeNodeId: res.node.id, onboardingDismissed: true });
    await get().refreshAll();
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

  createThread: async (worktreeId, provider) => {
    const { transport, localEnv } = get();
    const chosen: AgentProvider =
      provider ??
      (localEnv?.codex.installed ? "codex" : localEnv?.claude.installed ? "claude_code" : "api");
    try {
      const res = await transport.call("thread.create", { worktreeId, provider: chosen, policy: "auto" });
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
      inspectorOpen: true,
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
      inspectorOpen: true,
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
