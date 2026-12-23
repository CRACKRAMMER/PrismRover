import {linkedFolders,folderName} from "./folders";
import { brandName } from "@/platform/workspaces";
import {capture} from "@/platform/runtime";
import { hasGit,product } from "@/platform/workspaces";
import {terminalTabs,forgetTerminal} from "./terminalTabs";
import type {Desk} from "@prism-rover/protocol";
import {busyProject,isVirtualThread,projectItems,projectList,markProject,type ProjectState} from "./projects";
import { useClosedTabsStore } from "./closedTabsStore";
import {scopeOf,useDocuments,nextTabId} from "./documents";
import {LocalDrafts, remember} from "./persistent";
import { promptTitle, threadDrafts } from "./threadDrafts";
import { restoreDevices, forgetDevice } from "@/transport/pairing";
import { create } from "zustand";
import type {
  AgentCommandItem,
  AgentInfo,
  AgentProvider,
  ApiProfile,
  ApiProfileProtocol,
  Checkpoint,
  ContextAttachment,
  CoordDevice,
  CoordPairingToken,
  DoctorReport,
  GitDiffResult,
  GitStatusResult,
  InlineDiffCommentInput,
  PermissionDecision,
  PermissionPolicy,
  PermissionRequest,
  PortForward,
  ProviderInstance,
  PtySession,
  QuestionRequest,
  Repository,
  SshTargetConfig,
  Thread,
  ThreadEvent,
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
  bindHost,
  LiveRoverTransport,
  WsRoverTransport,
  capturePairingToken,
  type AddNodeRequest,
  type ConnectionState,
  type RoverTransport,
  type TargetNode,
} from "@/transport";

export type LayoutMode = "split" | "focus" | "inspector";
export type WorkspaceView = "chat" | "rover" | "bots" | "automations";
const desktopWorkspace = () => window.matchMedia("(min-width: 768px)").matches;
export type InspectorTab =
  | "diff"
  | "files"
  | "pty"
  | "ports"
  | "automation"
  | "home"
  | "connectors"
  | "dag"
  | "memory"
  | "racing"
  | "sidechat";
export type MobileTab = "chat" | "diff" | "pty";
export type DiffViewMode = "unified" | "split";
export type DiffScope = "unstaged" | "staged" | "base";
export type SettingsTab = "models" | "sessions"|"schedules"|"shortcuts"| "extensions" | "host" | "agents" | "doctor" | "appearance" | "general" | "profiles" | "guardrails" | "coord" | "ssh";

export interface ToastMessage {
  id: number;
  kind: "info" | "success" | "error";
  text: string;
}

const PREFIX_STORAGE_KEY = "prismrover.workbenchPrefix";

function readStoredPrefix(): string {
  if (typeof localStorage === "undefined") return "!";
  const raw = localStorage.getItem(PREFIX_STORAGE_KEY)?.trim();
  if (raw && raw.length === 1) return raw;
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
  workbenchPrefix:string;
  desk?:Desk;
  hiddenThreads:Thread[];
  refreshDesk:()=>Promise<void>;

  // Domain Data
  nodes: TargetNode[];
  access: "view" | "control";
  activeNodeId: string | null;
  repos: Repository[];
  archivedProjects:Repository[];
  removedProjects:Repository[];
  changeProject:(id:string,state?:ProjectState)=>Promise<void>;
  folderLinks: import("@prism-rover/protocol").FolderLink[];
  folderTargets: Worktree[];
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
  agents: AgentInfo[];
  providerInstances: ProviderInstance[];
  providersRevision: number;
  canManageAgents: boolean;
  agentError: string | null;
  scanningAgents: boolean;
  refreshAgents: (refresh?: boolean) => Promise<void>;
  refreshProviderInstances: (driver?: string) => Promise<void>;
  upsertProviderInstance: (
    instance: Omit<ProviderInstance, "id"> & { id?: string },
  ) => Promise<{ instance: ProviderInstance; catalogOnly: boolean }>;
  deleteProviderInstance: (id: string) => Promise<void>;
  probeDoctor: (refresh?: boolean) => Promise<DoctorReport>;
  apiProfiles: ApiProfile[];
  coordUrl: string;
  coordDevices: CoordDevice[];
  sshTargets: SshTargetConfig[];
  queuedComments: InlineDiffCommentInput[];
  diffScope: DiffScope;
  lastDiagnosis: NetworkDiagnosis | null;

  // UI & Layout (Codex-Minimal: Inspector collapsed by default, explicit closable tabs)
  workspaceView: WorkspaceView;
  sidebarCollapsed: boolean;
  inspectorOpen: boolean;
  layoutMode: LayoutMode;
  inspectorTab: InspectorTab;
  openInspectorTabs: InspectorTab[];
  diffViewMode: DiffViewMode;
  selectedDiffFile: string | null;
  openBrowser:(url?:string)=>void;
  openPlan:(turn:number,title:string)=>void;
  openPortPreview:(id:string)=>void;
  openLocalFile:(file:File)=>void;
  mobileTab: MobileTab;
  mobileDrawerOpen: boolean;

  // Thread activity & stall watchdog
  stalledThreads: Record<string, { turn: number; silentSec: number }>;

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
  ensureLocalConnection: (env?: LocalEnvReport) => Promise<boolean>;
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
  selectWorktree: (worktreeId: string, overview?:boolean) => Promise<void>;
  setSidebarCollapsed: (v: boolean) => void;
  setWorkspaceView: (view: WorkspaceView) => void;
  setInspectorOpen: (open: boolean) => void;
  toggleInspectorTab: (tab: InspectorTab) => void;
  openToolTab: (tab: InspectorTab, opts?: { background?: boolean }) => void;
  closeToolTab: (tab: InspectorTab) => void;
  reopenLastClosedTab: () => boolean;
  setLayoutMode: (mode: LayoutMode) => void;
  setInspectorTab: (tab: InspectorTab) => void;
  setDiffViewMode: (m: DiffViewMode) => void;
  setSelectedDiffFile: (path: string | null) => void;
  openFileInEditor: (path: string, line?: number, folderId?:string) => void;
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
    model?: string;
    maxTokens?: number;
    contextWindow?: number;
    cliPassthrough?: boolean;
  }) => Promise<void>;
  deleteApiProfile: (id: string) => Promise<void>;
  testApiProfile: (id: string) => Promise<{ ok: boolean; rttMs: number; statusCode: number; modelListed?:boolean; message: string }>;
  probeApiProfileModels: (params: {
    id?: string;
    protocol?: ApiProfileProtocol;
    baseUrl?: string;
    apiKey?: string;
  }) => Promise<{ ok: boolean; models: string[]; message: string; rttMs: number; endpoint?: string }>;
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
  renameThread: (threadId: string, title: string) => Promise<boolean>;
  sendPrompt: (text: string, mode: "plan" | "execute", attachments?: ContextAttachment[], grillMe?:boolean) => Promise<boolean>;
  editRequest?: {threadId:string; event:ThreadEvent<"user_message">};
  grillDraft: {threadId:string} | null;
  answerQuestion: (questionId: string, answers: Record<string, string[]>, cancelled?: boolean) => Promise<void>;
  refreshAgentCommands: () => Promise<void>;
  searchWorktreeFiles: (query: string) => Promise<Array<{ path: string; size?: number; folderId?:string;label?:string }>>;
  cancelTurn: () => Promise<void>;
  resolvePermission: (permissionId: string, decision: PermissionDecision, reason?: string) => Promise<void>;
  handoffToTerminal: (threadId: string) => Promise<void>;
  setThreadPolicy: (threadId: string, policy: PermissionPolicy) => Promise<void>;
  restartThreadRuntime: (threadId: string) => Promise<void>;
  dismissPolicyRestart: () => void;
  handoffThread: (threadId: string, toProvider: AgentProvider, toModel?: string, instructions?: string, toProfileId?: string, toReasoningEffort?: string, toRoleId?:string, toInstanceId?:string) => Promise<boolean>;
  sendInlineComment: (params: {
    filePath: string;
    side: "old" | "new";
    lineStart: number;
    lineEnd: number;
    codeSnippet: string;
    comment: string;
  }) => Promise<void>;
  viewCheckpointDiff: (checkpoint: Checkpoint, path?: string) => Promise<void>;
  clearCheckpointDiff: () => void;
  rollbackCheckpoint: (threadId: string, checkpointId: string, expectedRevision:string) => Promise<void>;

  // Git Actions
  stageFiles: (worktreeId: string, opts: { paths?: string[]; all?: boolean; unstage?: boolean }) => Promise<void>;
  draftCommitMessage: (worktreeId: string) => Promise<{ subject: string; body: string }>;
  commitChanges: (worktreeId: string, message: string, reviewed: GitStatusResult, pushAfter?: boolean) => Promise<boolean>;
  retryPush: (worktreeId:string) => Promise<void>;
  pendingPush: Record<string,{commitSha:string;branch:string}>;

  // Nodes / Worktrees / Threads / PTY / Ports
  addNode: (req: AddNodeRequest) => Promise<string[]>;
  removeNode: (nodeId: string) => Promise<void>;
  createWorktree: (opts: {
    repoId: string;
    branch: string;
    baseBranch: string;
    targetId: string;
    runSetupCommands: boolean;
    trustSetup?: boolean;
  }) => Promise<{
    worktreeId: string;
    setupTrustRequired?: { repoId: string; sha256: string; commands: string[] };
  } | void>;
  trustRepoSetup: (opts: { repoId: string; sha256: string; worktreeId?: string }) => Promise<void>;
  forkThread: (threadId:string, messageId?:string, opts?: { sideChat?: boolean; title?: string })=>Promise<Thread | null>;
  createThread: (worktreeId: string, provider?: AgentProvider, model?: string, profileId?: string, first?: {roleId?:string;text:string; doc?:import("@tiptap/core").JSONContent; attachments?:ContextAttachment[]; grillMe?:boolean; mode:"plan"|"execute"; policy?:PermissionPolicy}, reasoningEffort?: string, instanceId?: string) => Promise<boolean | void>;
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
  unsubs.push(transport.on("folders.changed",(_,meta)=>{if(meta.nodeId===get().activeNodeId)void get().refreshAll()}));
  unsubs.push(transport.on("desk.changed",(_,meta)=>{if(meta.nodeId===get().activeNodeId)void get().refreshDesk()}));
  unsubs.push(
    transport.on("providers.updated", (_, meta) => {
      if (meta.nodeId !== get().activeNodeId) return;
      set((s) => ({ providersRevision: s.providersRevision + 1 }));
      void get().refreshAgents(false);
      void get().refreshProviderInstances();
    }),
  );
  unsubs.push(transport.on("agent.commandsChanged", ({threadId}, meta) => {
    if (meta.nodeId === get().activeNodeId && threadId === get().activeThreadId) void get().refreshAgentCommands();
  }));
  unsubs.push(transport.on("agent.providersChanged", (_, meta) => {
    if (meta.nodeId === get().activeNodeId) void get().refreshAgents();
  }));
  unsubs.push(transport.on("device.accessChanged", ({access}, meta) => {
    if (meta.nodeId === get().activeNodeId) {
      accessEpoch++;
      set({access: access === "control" ? "control" : "view"});
    }
  }));

  unsubs.push(
    transport.onState((connectionState) => {
      set({ connectionState });
      if (connectionState.phase === "unauthorized") {
        const zh = get().locale === "zh";
        get().showToast(
          zh
            ? "未授权：配对令牌无效或已过期，请检查令牌后重试。"
            : "Unauthorized: invalid or expired pairing token.",
          "error",
        );
      } else if (connectionState.phase === "open") {
        const r=connectionState.recovery;
        if(r&&r.host===get().activeNodeId){
          const zh=get().locale==="zh";
          get().showToast(r.gap?(zh?"历史事件不完整，正在重新同步工作区":"Event history incomplete. Reloading workspace."):(zh?"已恢复连接，补回 "+r.count+" 条事件":"Reconnected · "+r.count+" events replayed"),r.gap?"error":"success");
        }
        // Native connect resolves after the handshake. During boot its caller awaits the first snapshot.
        if (!get().booting || platform.kind !== "tauri") void get().refreshAll();
      }
    }),
  );

  unsubs.push(
    transport.onNodes((nodes) => {
      set({ nodes });
      const active = get().activeNodeId;
      if (active && nodes.some(n=>n.id===active && n.status!=="online")) {
        accessEpoch++;
        set({access:"view"});
      }
      if (!active || !nodes.some(n => n.id === active)) {
        const next = nodes.find(n => n.status === "online");
        if (next) get().selectNode(next.id);
        else if (active && !nodes.length) set({ ...emptyHost(), activeNodeId: null, transport: initialTransport });
      }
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
    transport.on("thread.event", ({ event }, meta) => {
      if (meta.nodeId !== get().activeNodeId) return;
      const tid = event.threadId;
      if(event.kind==="status_changed" && ["working","blocked"].includes(event.payload.current) && !get().threads.some(t=>t.id===tid)) void get().refreshAll();
      if (event.kind === "assistant_delta") {
        const { messageId, delta, done } = event.payload;
        set((s) => {
          const curThread = { ...(s.streamingDeltas[tid] ?? {}) };
          if (done) {
            delete curThread[messageId];
          } else {
            curThread[messageId] = (curThread[messageId] ?? "") + delta;
          }
          const nextStalled = s.stalledThreads[tid]
            ? Object.fromEntries(
                Object.entries(s.stalledThreads).filter(([k]) => k !== tid),
              )
            : s.stalledThreads;
          return {
            streamingDeltas: { ...s.streamingDeltas, [tid]: curThread },
            stalledThreads: nextStalled,
          };
        });
        return;
      }

      set((s) => {
        const prev = s.threadEvents[tid] ?? [];
        const exists = prev.some((e) => e.id === event.id);
        if (exists) return s;
        const nextEvents = [...prev, event];
        let nextThreads = s.threads;
        let nextCheckpoints = s.checkpoints;

        if(event.kind==="user_message"){nextThreads=s.threads.map(t=>t.id===tid?{...t,turnCount:Math.max(t.turnCount,event.turn)}:t);}
        else if (event.kind === "status_changed") {
          const pushed = (event.payload as { thread?: Thread }).thread;
          nextThreads = s.threads.map((t) =>
            t.id === tid
              ? {
                  ...t,
                  ...(pushed
                    ? {
                        ...pushed,
                        title:
                          pushed.title && pushed.title !== t.title
                            ? pushed.title
                            : s.desk?.sessions[t.id]?.title || pushed.title || t.title,
                      }
                    : {}),
                  status: event.payload.current,
                  updatedAt: event.timestamp,
                }
              : t,
          );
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
              ? { ...t, provider: event.payload.toProvider, model: event.payload.toModel ?? "", profileId:event.payload.toProfileId, reasoningEffort:event.payload.toReasoningEffort, status:"idle", updatedAt: event.timestamp }
              : t,
          );
        } else if (event.kind === "checkpoint") {
          const prevCps = s.checkpoints[tid] ?? [];
          if (!prevCps.some((c) => c.id === event.payload.checkpoint.id)) {
            nextCheckpoints = { ...s.checkpoints, [tid]: [...prevCps, event.payload.checkpoint] };
          }
        }

        const clearStall =
          s.stalledThreads[tid] &&
          (event.kind !== "status_changed" || event.payload.current !== "working");
        const nextStalled = clearStall
          ? Object.fromEntries(
              Object.entries(s.stalledThreads).filter(([k]) => k !== tid),
            )
          : s.stalledThreads;

        const clearDeltas =
          s.streamingDeltas[tid] &&
          Object.keys(s.streamingDeltas[tid]).length > 0 &&
          (event.kind === "assistant_message" ||
            event.kind === "error" ||
            (event.kind === "status_changed" && event.payload.current !== "working"));
        const nextDeltas = clearDeltas
          ? { ...s.streamingDeltas, [tid]: {} }
          : s.streamingDeltas;

        return {
          threadEvents: { ...s.threadEvents, [tid]: nextEvents },
          threads: nextThreads,
          checkpoints: nextCheckpoints,
          stalledThreads: nextStalled,
          streamingDeltas: nextDeltas,
        };
      });
    }),
  );

  unsubs.push(
    transport.on("thread.stalled", ({ threadId, turn, silentSec }, meta) => {
      if (meta.nodeId !== get().activeNodeId) return;
      set((s) => ({
        stalledThreads: {
          ...s.stalledThreads,
          [threadId]: { turn, silentSec },
        },
      }));
    }),
  );

  unsubs.push(
    transport.on("permission.requested", ({ permission }, meta) => {
      if (meta.nodeId !== get().activeNodeId) return;
      set((s) => {
        const nextPerms = [...s.permissions.filter((p) => p.id !== permission.id), permission];
        return { permissions: nextPerms };
      });
      void platform.notify(`${brandName} · 等待审批`, `${permission.title}: ${permission.command ?? permission.filePath ?? ""}`);
    }),
  );

  unsubs.push(
    transport.on("permission.resolved", ({ permission }, meta) => {
      if (meta.nodeId !== get().activeNodeId) return;
      set((s) => {
        const nextPerms = s.permissions.map((p) => (p.id === permission.id ? permission : p));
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
    transport.on("question.requested", ({ question }, meta) => {
      if (meta.nodeId !== get().activeNodeId) return;
      set((s) => ({
        questions: [...s.questions.filter((q) => q.id !== question.id), question],
      }));
    }),
  );

  unsubs.push(
    transport.on("question.resolved", ({ question }, meta) => {
      if (meta.nodeId !== get().activeNodeId) return;
      set((s) => ({
        questions: s.questions.map((q) => (q.id === question.id ? question : q)),
      }));
    }),
  );

  unsubs.push(
    transport.on("needsYou.updated", ({ items }, meta) => {
      if (meta.nodeId !== get().activeNodeId) return;
      void import("./useV2Store").then(({ useV2Store }) =>
        useV2Store.getState().applyNeedsYou(items),
      );
    }),
  );

  unsubs.push(
    transport.on("verification.updated", (report, meta) => {
      if (meta.nodeId !== get().activeNodeId) return;
      void import("./useV2Store").then(({ useV2Store }) =>
        useV2Store.getState().applyVerificationReport(report),
      );
    }),
  );

  unsubs.push(
    transport.on("racing.updated", (session, meta) => {
      if (meta.nodeId !== get().activeNodeId) return;
      void import("./useV2Store").then(({ useV2Store }) =>
        useV2Store.getState().applyRacingSession(session),
      );
    }),
  );

  unsubs.push(
    transport.on("port.discovered", ({ ports }, meta) => {
      if (meta.nodeId !== get().activeNodeId) return;
      void import("./useV2Store").then(({ useV2Store }) =>
        useV2Store.getState().applyDiscoveredPorts(ports),
      );
    }),
  );

  unsubs.push(
    transport.on("fs.changed", ({ worktreeId }, meta) => {
      if (meta.nodeId !== get().activeNodeId) return;
      void get().refreshWorktreeGit(worktreeId);
    }),
  );

  unsubs.push(transport.on("pty.changed", ({session},meta) => {
    if (meta.nodeId !== get().activeNodeId || !product.features.terminal) return;
    if (session.status === "exited" && session.exitCode === 0) forgetTerminal(transport, session.id);
    set(s => terminalTabs(s, [...s.ptySessions.filter(p=>p.id!==session.id),session],transport));
  }));
  unsubs.push(
    transport.on("pty.exit", ({ sessionId, exitCode, exitedAt }, meta) => {
      if (meta.nodeId !== get().activeNodeId) return;
      if(exitCode===0)forgetTerminal(transport,sessionId);
      set(s=>terminalTabs(s,s.ptySessions.map(p=>p.id===sessionId ? {...p,status:"exited",exitCode,exitedAt}:p),transport));
    }),
  );
}

let scanId = 0;
// Permission pushes and host changes invalidate pending role lookups.
let accessEpoch = 0;
let workbenchSnapshot = 0;
let appliedSnapshot = 0;
// Let the host finish its bounded Codex/ACP handshake and return an explicit
// rejection before the client gives up. These requests are never replayed.
const agentStartOptions = { timeoutMs: 75_000 };
const emptyCatalog = {
  agents: [], providerInstances: [], providersRevision: 0, canManageAgents: false, agentError: null, scanningAgents: false,
};

export const initialTransport = new LiveRoverTransport();
const lastSelection = new LocalDrafts<{activeWorktreeId: string; activeThreadId: string | null}>(
  "selection", v=>typeof v.activeWorktreeId==="string" && (v.activeThreadId===null || typeof v.activeThreadId==="string"),
);
function sessionList(all:Thread[],desk?:Desk){
 const threads:Thread[]=[],hiddenThreads:Thread[]=[];
 for(const th of all){
  const info=desk?.sessions[th.id];
  const target=info?.state==="archived"||info?.state==="trash"?hiddenThreads:threads;
  target.push(info?.title?{...th,title:info.title}:th);
 }
 return {threads,hiddenThreads};
}
export function normalizeSearchFiles(
  raw: unknown,
): Array<{ path: string; size?: number }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ path: string; size?: number }> = [];
  for (const item of raw) {
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (trimmed) out.push({ path: trimmed });
    } else if (
      item &&
      typeof item === "object" &&
      typeof (item as { path?: unknown }).path === "string"
    ) {
      const path = (item as { path: string }).path.trim();
      const size = (item as { size?: unknown }).size;
      if (path) {
        out.push({
          path,
          size: typeof size === "number" ? size : undefined,
        });
      }
    }
  }
  return out;
}

function emptyHost(): Partial<WorkbenchState> {
  return {
    ...emptyCatalog,
    folderLinks:[],folderTargets:[],repos: [], archivedProjects:[], removedProjects:[], worktrees: [], threads: [], activeThreadId: null, activeWorktreeId: null,
    threadEvents: {}, streamingDeltas: {}, stalledThreads: {}, checkpoints: {}, permissions: [], questions: [],
    desk:undefined,hiddenThreads:[],grillDraft:null,editRequest:undefined, agentCommands: [], gitStatus: {}, gitDiff: {}, checkpointDiffView: null,
    ptySessions: [], activePtyId: null, portForwards: [], activePortId: null,
    apiProfiles: [], sshTargets: [], queuedComments: [], selectedDiffFile: null,
    openInspectorTabs: [], inspectorOpen: false,
    policyRestartBanner: null,
    newWorktreeOpen: false, handoffOpen: false,
  };
}

export const useWorkbenchStore = create<WorkbenchState>((set, get) => ({
  transport: initialTransport,
  connectionState: initialTransport.getState(),
  ...emptyCatalog,
  booting: true,
  localEnv: null,
  probingEnv: false,
  remoteControlEnabled: false,
  remoteControlBusy: false,
  onboardingDismissed: true,

  locale: (typeof localStorage !== "undefined" && (localStorage.getItem("prismrover.locale") as Locale)) || "zh",
  themePreference: readStoredThemePreference(),
  workbenchPrefix: readStoredPrefix(),hiddenThreads:[],

  nodes: [],
  access: "control",
  activeNodeId: null,
  repos: [], archivedProjects:[], removedProjects:[],
  worktrees: [], folderLinks:[], folderTargets:[],
  threads: [],
  activeWorktreeId: null,
  activeThreadId: null,
  threadEvents: {},
  streamingDeltas: {},
  stalledThreads: {},
  checkpoints: {},
  permissions: [],
  questions: [],
  agentCommands: [],
  policyRestartBanner: null,
  pendingPush: {},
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

  workspaceView: "chat",
  sidebarCollapsed: false,
  inspectorOpen: false,
  layoutMode: "split",
  inspectorTab: "diff",
  openInspectorTabs: [],
  diffViewMode: "unified",
  selectedDiffFile: null,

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
    attachTransportListeners(initialTransport, get, set);
    try {
      const paired = await capturePairingToken();
      const env = await get().probeLocalEnv();
      const desktop = platform.kind === "tauri" && !platform.isMobileOS && env.supportsLocal;
      if (desktop && (env.daemon.running || (env.hasLocalState && !paired))) {
        // Reopen the registered workspace through the host, never via repo.add on scan results.
        if (!await get().ensureLocalConnection(env)) throw new Error("Local host unavailable");
      } else {
        const saved = await platform.secureStore.get("live_primary_url");
        if (paired || env.daemon.running || (saved && (platform.kind !== "tauri" || !saved.includes("127.0.0.1")))) {
          await initialTransport.connect(env.daemon.running && env.daemon.localUrl
            ? { url: env.daemon.localUrl, token: env.daemon.authToken }
            : undefined);
        }
      }
      if (get().transport.getState().phase === "open") await get().refreshAll();
    } catch {
      get().showToast(get().locale === "zh"
        ? "无法恢复连接，请检查设备存储和主机状态后重试。"
        : "Could not restore the connection. Check device storage and host availability.", "error");
    } finally {
      set({ booting: false });
      if (platform.kind === "tauri") {
        void restoreDevices(initialTransport).catch(error=>get().showToast(String(error),"error"));
      }
    }
  },

  probeLocalEnv: async () => {
    set({ probingEnv: true });
    try {
      const env = await platform.native.probeLocalEnv();
      set({
        localEnv: env,
        remoteControlEnabled: initialTransport.localId ? get().remoteControlEnabled : env.daemon.remoteEnabled,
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

  ensureLocalConnection: async (report) => {
    const selectLocal = () => {
      const local = get().nodes.find(n => n.status === "online" && (n.linkKind === "local" || n.id === initialTransport.localId));
      if (!local) return false;
      get().selectNode(local.id);
      return true;
    };
    if (selectLocal()) return true;
    const env = report ?? await get().probeLocalEnv();
    if (env.daemon.running && env.daemon.localUrl) {
      await get().transport.connect({ url: env.daemon.localUrl, token: env.daemon.authToken });
      return selectLocal();
    }
    if (!env.supportsLocal) return false;
    // Start strictly loopback-only private local engine (zero exposed ports when remote control is OFF).
    const status = await platform.native.localEngineStart(false);
    set((s) => ({
      localEnv: s.localEnv ? { ...s.localEnv, daemon: status } : s.localEnv,
      remoteControlEnabled: status.remoteEnabled,
    }));
    if (status.localUrl) {
      await get().transport.connect({ url: status.localUrl, token: status.authToken });
    }
    return selectLocal();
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
      const { transport } = get();
      const repoRes = await transport.call("repo.add", { path: clean, kind: product.defaultWorkspace || undefined });
      if(transport !== get().transport)return;
      markProject(get().activeNodeId,repoRes.repository.id);
      await get().refreshAll();
      if (transport !== get().transport) return;
      const trees = get().worktrees.filter((w) => w.repoId === repoRes.repository.id);
      const main = trees.find(w => w.isMain) ?? trees[0];
      if (!main) throw new Error("Repository has no available worktree");
      await get().selectWorktree(main.id);
      if (preferredProvider && !get().activeThreadId && get().transport === transport)
        await get().createThread(main.id, preferredProvider);
      set({ onboardingDismissed: true });
      get().showToast(`${repoRes.repository.name} ✓`, "success");
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  toggleRemoteControl: async (enable) => {
    set({ remoteControlBusy: true });
    try {
      if (!initialTransport.localId && !await get().ensureLocalConnection()) throw new Error("Local engine unavailable");
      const nodeId = initialTransport.localId;
      if (!nodeId) throw new Error("Local engine unavailable");
      const status = await initialTransport.call("engine.setRemote", { enabled: enable }, { nodeId });
      set({ remoteControlEnabled: status.remote });
    } catch (err) {
      get().showToast(String(err), "error");
    } finally {
      set({ remoteControlBusy: false });
    }
  },

  setOnboardingDismissed: (onboardingDismissed) => set({ onboardingDismissed }),

  refreshAgents: async (refresh = false) => {
    const { transport, activeNodeId } = get();
    if (!activeNodeId || transport.getState().phase !== "open") return;
    const scan = ++scanId;
    set({scanningAgents:true, agentError:null});
    try {
      const result = await transport.call(
        "agent.listProviders",
        refresh ? { refresh: true } : undefined,
      );
      if (scan !== scanId || get().transport !== transport) return;
      set((s) => ({
        agents: result.providers,
        providerInstances: result.instances ?? s.providerInstances,
        canManageAgents: result.canManage,
        scanningAgents: false,
      }));
    } catch (err) {
      if (scan !== scanId || get().transport !== transport) return;
      set({scanningAgents:false, agentError:String(err)});
    }
  },

  refreshProviderInstances: async (driver) => {
    const { transport, activeNodeId } = get();
    if (!activeNodeId || transport.getState().phase !== "open") return;
    try {
      const res = await transport.call("provider.listInstances", driver ? { driver } : undefined);
      if (get().transport !== transport) return;
      set({ providerInstances: res.instances ?? [] });
    } catch {
      /* daemon may not yet support instances */
    }
  },

  upsertProviderInstance: async (instance) => {
    await get().ensureLocalConnection();
    const res = await get().transport.call("provider.upsertInstance", { instance });
    set((s) => ({
      providerInstances: [
        ...s.providerInstances.filter((i) => i.id !== res.instance.id),
        res.instance,
      ],
      providersRevision: s.providersRevision + 1,
    }));
    void get().refreshAgents(false);
    return res;
  },

  deleteProviderInstance: async (id) => {
    await get().transport.call("provider.deleteInstance", { instanceId: id });
    set((s) => ({
      providerInstances: s.providerInstances.filter((i) => i.id !== id),
      providersRevision: s.providersRevision + 1,
    }));
    void get().refreshAgents(false);
  },

  probeDoctor: async (refresh = false) => {
    await get().ensureLocalConnection();
    return get().transport.call("agent.probeDoctor", { refresh });
  },

  changeProject: async(id,state)=>{
    const s=get();
    if(!s.activeNodeId || s.access==="view")return;
    const trees=s.worktrees.filter(w=>w.repoId===id);
    const scopes=new Set(trees.map(w=>scopeOf({activeNodeId:s.activeNodeId,activeWorktreeId:w.id})));
    if(state && (busyProject(id,s) || s.threads.some(t=>trees.some(w=>w.id===t.worktreeId)&&(s.desk?.sessions[t.id]?.queue.length||s.questions.some(q=>q.threadId===t.id&&q.status==="pending"))) || useDocuments.getState().tabs.some(t=>scopes.has(t.scope) && (t.saving||t.dirty)))){
      s.showToast(s.locale==="zh"?"项目仍有活动任务、终端、端口或未保存文件，请先处理。":"Finish work, close terminals and ports, and save changes first.","error");
      return;
    }
    markProject(s.activeNodeId,id,state);
    await s.refreshAll();
    if(get().transport!==s.transport)return;
    if(!state){
      const target=get().worktrees.find(w=>w.repoId===id);
      if(target)await get().selectWorktree(target.id);
      else if(!get().repos.some(r=>r.id===id))s.showToast(s.locale==="zh"?"主机不可用，请稍后重试":"Host unavailable. Try again.","error");
    } else if(get().repos.some(r=>r.id===id)){
      markProject(s.activeNodeId,id);
      s.showToast(s.locale==="zh"?"项目仍在使用或主机不可用，已保留。":"Project still active or offline. Kept in list.","error");
    }
  },

  refreshDesk:async()=>{
 const {transport,activeNodeId}=get();
 try{
 const res=await transport.call("thread.list",undefined);
 const s=get();
 if(s.transport!==transport || !res.desk || res.desk.version<(s.desk?.version??0))return;
 const {threads,hiddenThreads}=sessionList(res.threads,res.desk);
 const allIDs=new Set(res.threads.map(t=>t.id));
 const events={...s.threadEvents};
 for(const th of [...s.hiddenThreads,...s.threads])if(!allIDs.has(th.id)){
 delete events[th.id];threadDrafts.delete(JSON.stringify([activeNodeId,th.id]));
 }
 if(threads.some(t=>!s.worktrees.some(w=>w.id===t.worktreeId)&&s.repos.some(r=>r.id===t.repoId)))return void s.refreshAll();
 const active=s.activeThreadId&&threads.some(t=>t.id===s.activeThreadId)?s.activeThreadId:null;
 set({desk:res.desk,hiddenThreads,threads:threads.filter(t=>s.worktrees.some(w=>w.id===t.worktreeId)||isVirtualThread(t)),activeThreadId:active,threadEvents:events})
 }catch(err){if(transport===get().transport)get().showToast(String(err),"error")}
 },
  refreshAll: async () => {
    const { transport } = get();
    if (!get().activeNodeId || transport.getState().phase !== "open") return;
    const request = ++workbenchSnapshot;
    // thread.prompt and its status event can start two refreshes. A pending
    // refresh must not hide a completed one from createThread/selectThread.
    // Discard an older response only once a newer snapshot was actually applied.
    const current = () => request >= appliedSnapshot && get().transport === transport;
    try {
      if (!get().scanningAgents) void get().refreshAgents();
      const snapshot = ++accessEpoch;
      void transport.call("device.access", undefined).then(({access}) => {
        if (snapshot === accessEpoch && get().transport === transport)
          set({access: access === "control" ? "control" : "view"});
      }).catch(() => {});
      const local = initialTransport.localId;
      if (local) void initialTransport.call("engine.status", undefined, {nodeId:local})
        .then(status => set({remoteControlEnabled:status.remote})).catch(() => {});
      const before = get();
      const [repoRes, wtRes, sessions, permRes, ptyRes, portRes, questionRes] = await Promise.all([
        transport.call("repo.list", undefined),
        transport.call("worktree.list", undefined),
        transport.call("thread.list", undefined),
        transport.call("permission.list", { status: "all" }),
        product.features.terminal ? transport.call("pty.list", undefined) : {sessions:[]},
        product.features.remoteAccess ? transport.call("port.list", undefined) : {forwards:[]},
        transport.call("question.list", undefined).catch(() => null),
      ]);
      if (!current()) return;
      // A desk.changed event can overtake this response. Retry only this
      // resource once. Never replay the entire request on a stale host.
      const stale = (desk?: Desk) => (get().desk?.version ?? 0) > (desk?.version ?? 0);
      const thRes = stale(sessions.desk)
        ? await transport.call("thread.list", undefined)
        : sessions;
      if (!current()) return;
      if (stale(thRes.desk)) {
        get().showToast(get().locale === "zh"
          ? "主机会话列表版本过旧，已保留当前列表。请重新连接主机。"
          : "Outdated session list. Kept the current list. Reconnect to the host.", "error");
        return;
      }
      const nodes = transport.listNodes();
      const { activeNodeId, activeThreadId, activeWorktreeId: previous } = get();
      const visible=sessionList(thRes.threads,thRes.desk);
      const {repos,archivedProjects,removedProjects,worktrees,threads}=projectList(activeNodeId,repoRes.repositories,{
        worktrees:wtRes.worktrees,threads:visible.threads,ptySessions:ptyRes.sessions,portForwards:portRes.forwards,
      });
      const saved = activeNodeId && !previous ? lastSelection.get(activeNodeId) : undefined;
      const selected = worktrees.find(w => w.id === (previous ?? saved?.activeWorktreeId));
      const wanted = activeThreadId ?? saved?.activeThreadId;
      const activeThread =
        threads.find(
          (t) =>
            t.id === wanted &&
            (isVirtualThread(t) || !selected || t.worktreeId === selected.id),
        ) ??
        (selected
          ? null
          : (threads.find((t) => t.id !== "rover_main") ?? threads[0]));
      const activeWorktreeId =
        selected?.id ??
        (activeThread && !isVirtualThread(activeThread)
          ? activeThread.worktreeId
          : undefined) ??
        worktrees[0]?.id ??
        null;
      if (activeNodeId && activeWorktreeId) {
        lastSelection.set(activeNodeId,{activeWorktreeId,activeThreadId:activeThread?.id ?? null});
      }
      const activePortId =
        get().activePortId && portRes.forwards.some((p) => p.id === get().activePortId)
          ? get().activePortId
          : (portRes.forwards[0]?.id ?? null);

      appliedSnapshot = request;
      set({
        nodes,
        activeNodeId,
        folderLinks:wtRes.folderLinks ?? [], folderTargets:wtRes.worktrees,
        desk:thRes.desk,hiddenThreads:visible.hiddenThreads,repos,archivedProjects,removedProjects,
        ...(!selected && previous ? {checkpointDiffView:null,selectedDiffFile:null,inspectorOpen:false} : {}),
        worktrees,
        threads,
        activeThreadId: activeThread?.id ?? null,
        activeWorktreeId,
        ...(get().permissions === before.permissions ? {permissions: permRes.permissions} : {}),
        ...(Array.isArray(questionRes?.questions) && get().questions === before.questions ? {questions: questionRes.questions} : {}),
        ...terminalTabs(get(),ptyRes.sessions,transport),
        portForwards: portRes.forwards,
        activePortId,
      });
      if (activeNodeId === local || !platform.isMobileOS && !local) {
        void get().refreshApiProfiles();
        void get().refreshSshTargets();
        void get().refreshCoordDevices();
      }

      if (activeThread) {
        await get().loadThread(activeThread.id);
        void get().refreshAgentCommands();
      }
      if (current() && activeWorktreeId && activeWorktreeId === get().activeWorktreeId)
        await get().refreshWorktreeGit(activeWorktreeId);
    } catch (err) {
      if (current()) get().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  refreshWorktreeGit: async (worktreeId) => {
    if(!hasGit(get().worktrees.find(w=>w.id===worktreeId) ?? get().folderTargets.find(w=>w.id===worktreeId))) return;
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
        if(s.transport!==transport || !s.worktrees.some(w=>w.id===worktreeId))return s;
        if (s.diffScope !== diffScope) return s;
        const curSel = s.selectedDiffFile;
        const stillExists = curSel && diff.files.some((f) => f.path === curSel);
        return {
          gitStatus: { ...s.gitStatus, [worktreeId]: status },
          gitDiff: { ...s.gitDiff, [worktreeId]: diff },
          ...((s.desk?.version ?? 0) > (thRes.desk?.version ?? 0) ? {} :
            projectItems(s.repos, wtRes.worktrees, sessionList(thRes.threads, thRes.desk).threads)),
          selectedDiffFile: s.activeWorktreeId !== worktreeId || stillExists ? curSel : (diff.files[0]?.path ?? null),
        };
      });
    } catch {
      /* worktree may have been removed or daemon offline */
    }
  },

  loadThread: async (threadId) => {
    const { transport } = get();
    const before=get();
    const res = await transport.call("thread.get", { threadId });
    const events = [...res.events];
    let count = events.length;
    while (count === 1000) {
      const afterEventId = events.at(-1)?.eventId;
      if (!afterEventId) break;
      const page = await transport.call("thread.events",{threadId,afterEventId,limit:1000});
      if ((page.events.at(-1)?.eventId??0)<=afterEventId) break;
      events.push(...page.events);
      count=page.events.length;
    }
      if(transport!==get().transport)return;
      const isSpecialThread = threadId === "rover_main" || res.thread.roleId?.startsWith("bot:");
      if(!isSpecialThread && !get().threads.some(t=>t.id===threadId))return;
      const ids = new Set(events.map(e=>e.id));
      set((s) => {
        const exists = s.threads.some((t) => t.id === threadId);
        const updatedThread = {
          ...res.thread,
          title: s.desk?.sessions[threadId]?.title || res.thread.title,
        };
        return {
          threads: exists
            ? s.threads.map((t) =>
                t.id === threadId
                  ? {
                      ...updatedThread,
                      ...(s.threadEvents[threadId] !== before.threadEvents[threadId]
                        ? { status: t.status }
                        : {}),
                    }
                  : t,
              )
            : [...s.threads, updatedThread],
          threadEvents: { ...s.threadEvents, [threadId]: [...events,...(s.threadEvents[threadId]??[]).filter(e=>!ids.has(e.id))] },
          checkpoints: { ...s.checkpoints, [threadId]: res.checkpoints },
          questions:s.questions!==before.questions?s.questions:[
            ...s.questions.filter((q) => q.threadId !== threadId),
            ...(res.pendingQuestions ?? []),
          ],
        };
      });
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
    if (!clean)return;
    if (typeof localStorage !== "undefined") localStorage.setItem(PREFIX_STORAGE_KEY, clean);
    set({ workbenchPrefix: clean });
  },

  selectNode: (nodeId) => {
    const current = get();
    if (current.activeNodeId === nodeId || !current.nodes.some(n => n.id === nodeId)) return;
    const transport: RoverTransport = bindHost(initialTransport, nodeId, () => get().transport === transport);
    accessEpoch++;
    set({ ...emptyHost(), access:nodeId === initialTransport.localId ? "control" : "view", activeNodeId: nodeId, transport });
    void get().refreshAll();
  },

  selectThread: async (threadId) => {
    const t = get().threads.find((x) => x.id === threadId);
    if (!t) return;
    if (!desktopWorkspace()) useDocuments.getState().focus();
    const host=get().activeNodeId;
    if(host) lastSelection.set(host,{activeThreadId:threadId,activeWorktreeId:t.worktreeId});
    set({
      workspaceView: threadId === "rover_main" ? "rover" : "chat",
      activeThreadId: threadId,
      activeWorktreeId: t.worktreeId,
      checkpointDiffView: null,
      mobileDrawerOpen: false, mobileTab:"chat",
      onboardingDismissed: true,
    });
    await Promise.all([get().loadThread(threadId), get().refreshWorktreeGit(t.worktreeId)]);
    void get().refreshAgentCommands();
  },

  selectWorktree: async (worktreeId, overview) => {
    const w = get().worktrees.find((x) => x.id === worktreeId);
    if (!w) return;
    if (!desktopWorkspace()) useDocuments.getState().focus();
    const t = overview ? undefined : get().threads.find((x) => x.worktreeId === worktreeId);
    const host=get().activeNodeId;
    if(host) lastSelection.set(host,{activeThreadId:t?.id ?? null,activeWorktreeId:worktreeId});
    set({
      workspaceView: "chat",
      activeWorktreeId: worktreeId,
      activeThreadId: t?.id ?? null,
      checkpointDiffView: null,
      mobileDrawerOpen: false, mobileTab:"chat",
      onboardingDismissed: true,
    });
    await get().refreshWorktreeGit(worktreeId);
    if (t) {
      await get().loadThread(t.id);
      void get().refreshAgentCommands();
    }
  },

  setSidebarCollapsed: (sidebarCollapsed) => set({ sidebarCollapsed }),
  setWorkspaceView: (workspaceView) =>
    set({ workspaceView, mobileDrawerOpen: false, onboardingDismissed: true }),
  setInspectorOpen: (inspectorOpen) => {
    if (!inspectorOpen) {
      set({ inspectorOpen: false });
      return;
    }
    const s = get();
    const docsInScope = useDocuments
      .getState()
      .tabs.filter((t) => t.scope === scopeOf(s));
    if (s.openInspectorTabs.length === 0 && docsInScope.length === 0) {
      const hasChanges = s.activeWorktreeId
        ? (s.gitDiff[s.activeWorktreeId]?.files.length ?? 0) > 0
        : false;
      const fallback: InspectorTab = hasChanges ? "diff" : "files";
      set({
        inspectorOpen: true,
        inspectorTab: fallback,
        openInspectorTabs: [fallback],
      });
    } else {
      set({ inspectorOpen: true });
    }
  },
  toggleInspectorTab: (tab) => {
    const s = get();
    const docs = useDocuments.getState();
    if (
      s.inspectorOpen &&
      s.inspectorTab === tab &&
      s.openInspectorTabs.includes(tab) &&
      !docs.tabs.some((t) => t.id === docs.active && t.scope === scopeOf(s))
    ) {
      set({ inspectorOpen: false });
    } else {
      get().setInspectorTab(tab);
    }
  },
  openToolTab: (tab, opts) => {
    if (opts?.background) {
      // Non-disruptive background reveal (t3code #56014): ensure tab exists
      // without stealing focus from an active inspector/document tab.
      set((s) => ({
        openInspectorTabs: s.openInspectorTabs.includes(tab)
          ? s.openInspectorTabs
          : [...s.openInspectorTabs, tab],
      }));
      return;
    }
    get().setInspectorTab(tab);
  },
  closeToolTab: (tab) => {
    const s = get();
    const scope = scopeOf(s);
    if (s.openInspectorTabs.includes(tab)) {
      useClosedTabsStore.getState().pushClosed(scope, {
        kind: "tool",
        tabId: tab,
        closedAt: Date.now(),
      });
    }
    const nextTabs = s.openInspectorTabs.filter((t) => t !== tab);
    const docs = useDocuments.getState();
    const docsInScope = docs.tabs.filter((d) => d.scope === scope);
    const activeDocInScope = docsInScope.some((d) => d.id === docs.active);

    if (nextTabs.length === 0 && docsInScope.length === 0) {
      set({ openInspectorTabs: [], inspectorOpen: false });
      return;
    }
    if (!activeDocInScope && s.inspectorTab === tab) {
      if (nextTabs.length > 0) {
        set({
          openInspectorTabs: nextTabs,
          inspectorTab: nextTabs[nextTabs.length - 1],
        });
      } else {
        docs.focus(docsInScope[docsInScope.length - 1].id);
        set({ openInspectorTabs: [] });
      }
      return;
    }
    set({ openInspectorTabs: nextTabs });
  },
  reopenLastClosedTab: () => {
    const s = get();
    const scope = scopeOf(s);
    const entry = useClosedTabsStore.getState().popClosed(scope);
    if (!entry) return false;
    if (entry.kind === "tool") {
      get().setInspectorTab(entry.tabId as InspectorTab);
      return true;
    }
    const doc = entry.tab;
    useDocuments.getState().open({
      id: doc.id,
      scope: doc.scope,
      kind: doc.kind,
      path: doc.path,
      line: doc.line,
      folderId: doc.folderId,
      url: doc.url,
      threadId: doc.threadId,
      turn: doc.turn,
      portId: doc.portId,
    });
    set({ mobileTab: "chat", inspectorOpen: desktopWorkspace() });
    return true;
  },
  setLayoutMode: (layoutMode) =>
    set({ layoutMode, inspectorOpen: layoutMode !== "focus" }),
  setInspectorTab: (inspectorTab) => {
    if (desktopWorkspace()) useDocuments.getState().focus();
    set((s) => ({
      inspectorTab,
      openInspectorTabs: s.openInspectorTabs.includes(inspectorTab)
        ? s.openInspectorTabs
        : [...s.openInspectorTabs, inspectorTab],
      inspectorOpen: true,
    }));
  },
  setDiffViewMode: (diffViewMode) => set({ diffViewMode }),
  setSelectedDiffFile: (selectedDiffFile) => set({ selectedDiffFile }),
  openFileInEditor:(path,line,folderId)=>{
    const s=get();
    if(!s.activeWorktreeId)return;
    if(folderId&&!linkedFolders(s).some(w=>w.id===folderId))return;
    useDocuments.getState().open({id:JSON.stringify([s.activeNodeId,s.activeWorktreeId,path,...(folderId?[folderId]:[])]),scope:scopeOf(s),kind:"file",path,line,folderId});
    set({mobileTab:"chat",inspectorOpen:desktopWorkspace()});
  },
  openPlan:(turn,title)=>{
    const s=get(), scope=scopeOf(s), threadId=s.activeThreadId;
    if(!threadId)return;
    useDocuments.getState().open({id:JSON.stringify(["plan",scope,threadId,turn]),scope,kind:"plan",path:title,threadId,turn});
    set({mobileTab:"chat",inspectorOpen:desktopWorkspace()});
  },
  openPortPreview:portId=>{
    const s=get(),scope=scopeOf(s),port=s.portForwards.find(p=>p.id===portId);
    if(!port)return;
    useDocuments.getState().open({id:JSON.stringify(["port",scope,portId]),scope,kind:"port",path:port.label || ":"+port.localPort,portId});
    set({activePortId:portId,mobileTab:"chat",inspectorOpen:desktopWorkspace()});
  },
  openBrowser:url=>{
    useDocuments.getState().open({id:nextTabId(),scope:scopeOf(get()),kind:"browser",path:"",url});
    set({mobileTab:"chat",inspectorOpen:desktopWorkspace()});
  },
  openLocalFile:file=>{
    useDocuments.getState().open({id:nextTabId(),scope:scopeOf(get()),kind:"file",path:file.name,local:file});
    set({mobileTab:"chat",inspectorOpen:desktopWorkspace()});
  },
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
    void get().refreshAgents();
    get().showToast(`Profile "${res.profile.name}" saved (0600)`, "success");
  },
  deleteApiProfile: async (id) => {
    await get().transport.call("provider.deleteProfile", { id });
    set((s) => ({ apiProfiles: s.apiProfiles.filter((p) => p.id !== id) }));
    void get().refreshAgents();
    get().showToast("API Profile deleted", "info");
  },
  testApiProfile: async (id) => {
    return get().transport.call("provider.testProfile", { id });
  },
  probeApiProfileModels: async (params) => {
    await get().ensureLocalConnection();
    return get().transport.call("provider.probeProfileModels", params);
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
    if(!product.features.remoteAccess)return;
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

  renameThread: async (threadId, rawTitle) => {
    const title = rawTitle.trim();
    if (!title) return false;
    const { transport, desk } = get();
    try {
      const res = await transport.call("thread.rename", { threadId, title });
      const updated = res.thread;
      if (desk?.sessions[threadId]?.title) {
        void import("./outbox").then(({ editDesk }) =>
          editDesk({ action: "rename", threadId, text: updated.title }),
        );
      }
      set((s) => ({
        threads: s.threads.map((t) =>
          t.id === threadId
            ? { ...t, title: updated.title, updatedAt: updated.updatedAt }
            : t,
        ),
        hiddenThreads: s.hiddenThreads.map((t) =>
          t.id === threadId
            ? { ...t, title: updated.title, updatedAt: updated.updatedAt }
            : t,
        ),
      }));
      return true;
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : String(err), "error");
      return false;
    }
  },

  sendPrompt: async (text, mode, attachments, grillMe) => {
    const { transport, activeThreadId } = get();
    if (!activeThreadId || !text.trim()) return false;
    try {
      const { accepted } = await transport.call("thread.prompt", { threadId: activeThreadId, text: text.trim(), mode, attachments, grillMe, context:capture(get().activeWorktreeId??undefined,activeThreadId,attachments) }, agentStartOptions);
      return accepted;
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : String(err), "error");
      return false;
    }
  },

  grillDraft:null,

  answerQuestion: async (questionId, answers, cancelled = false) => {
    const { transport } = get();
    try {
      const res = await transport.call("question.answer", { questionId, answers, cancelled }, agentStartOptions);
      if(transport!==get().transport)return;
      set((s) => ({
        questions: s.questions.map((q) => (q.id === questionId ? res.question : q)),
      }));
    } catch (err) {
      if(transport!==get().transport)return;
      const pending=get().questions.find(q=>q.id===questionId);
      if(pending && pending.threadId===get().activeThreadId)await get().loadThread(pending.threadId);
      get().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  refreshAgentCommands: async () => {
    const { transport, threads, activeThreadId, activeWorktreeId } = get();
    if (transport.getState().phase !== "open") return;
    const thread = threads.find((t) => t.id === activeThreadId);
    if (!thread) return;
    const provider = thread.provider;
    const worktreeId = thread?.worktreeId ?? activeWorktreeId ?? undefined;
    try {
      const res = await transport.call("agent.listCommands", { threadId:thread.id, worktreeId, provider });
      if (get().transport === transport && get().activeThreadId === activeThreadId && get().threads.find(t=>t.id===activeThreadId)?.provider===provider) set({ agentCommands: res.commands ?? [] });
    } catch {
      /* daemon may not support listCommands yet */
    }
  },

  searchWorktreeFiles: async (query) => {
    const { transport, activeWorktreeId } = get();
    if (!activeWorktreeId || transport.getState().phase !== "open") return [];
    try {
      const folders = linkedFolders(get());
      const requests = [activeWorktreeId,...folders.map(w=>w.id)].map(async (worktreeId,i)=>{
        const result=await transport.call("fs.searchFiles",{worktreeId,query,limit:40}).catch(()=>null);
        const w=folders[i-1];
        return normalizeSearchFiles(result?.files).map(f=>w?{...f,folderId:w.id,label:folderName(w)+"/"+f.path}:f);
      });
      const groups=await Promise.all(requests);
      return Array.from({length:40},(_,i)=>groups.flatMap(g=>g.slice(i,i+1))).flat().slice(0,80);
    } catch {
      return [];
    }
  },

  cancelTurn: async () => {
    const { transport, activeThreadId } = get();
    if (!activeThreadId) return;
    await transport.call("thread.cancel", { threadId: activeThreadId });
    if(get().transport===transport)await get().loadThread(activeThreadId);
  },

  resolvePermission: async (permissionId, decision, reason) => {
    const { transport } = get();
    try {
      await transport.call("permission.resolve", { permissionId, decision, reason });
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  handoffToTerminal: async (threadId) => {
    const { transport } = get();
    try {
      const res = await transport.call("thread.handoffToTerminal", { threadId }, agentStartOptions);
      if (get().transport !== transport) return;
      set((s) =>
        terminalTabs(
          { ...s, activePtyId: res.session.id },
          [...s.ptySessions.filter((p) => p.id !== res.session.id), res.session],
          transport,
        ),
      );
      if (typeof window !== "undefined" && window.innerWidth < 768) {
        get().setMobileTab("pty");
      } else {
        get().setInspectorTab("pty");
      }
      void get().loadThread(threadId);
      get().showToast(
        get().locale === "zh"
          ? `已在独立终端启动: ${res.command}`
          : `Opened independent CLI terminal: ${res.command}`,
        "success",
      );
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  setThreadPolicy: async (threadId, policy) => {
    const { transport } = get();
    try {
      const res = await transport.call("thread.setPolicy", { threadId, policy });
      set((s) => ({
        threads: s.threads.map((t) => (t.id === threadId ? {...res.thread,title:s.desk?.sessions[t.id]?.title||res.thread.title} : t)),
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
      const res = await transport.call("thread.restart", { threadId, preserveSummary: true }, agentStartOptions);
      set((s) => ({
        threads: s.threads.map((t) => (t.id === threadId ? {...res.thread,title:s.desk?.sessions[t.id]?.title||res.thread.title} : t)),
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

  handoffThread: async (threadId, toProvider, toModel, instructions, toProfileId, toReasoningEffort, toRoleId, toInstanceId) => {
    const { transport } = get();
    try {
      const res = await transport.call("thread.handoff", { threadId, toProvider, toModel, instructions, toProfileId, toReasoningEffort, toRoleId, toInstanceId }, agentStartOptions);
      if(get().transport!==transport)return false;
      remember(get().activeNodeId,get().worktrees.find(w=>w.id===res.thread.worktreeId)?.repoId,toProvider,toModel,toProfileId,toReasoningEffort);
      set((s) => ({
        threads: s.threads.map((t) => (t.id === threadId ? {...res.thread,title:s.desk?.sessions[t.id]?.title||res.thread.title} : t)),
        handoffOpen: false,
      }));
      void get().refreshAgentCommands();
      get().showToast(`${get().locale==="zh"?"已切换至":"Switched to"} ${(product.roles as {id:string;name:string}[]).find(r=>r.id===toRoleId)?.name||res.thread.model||toProvider}`, "success");
      return true;
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : String(err), "error");
      return false;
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

  viewCheckpointDiff: async (checkpoint,path) => {
    const { transport } = get();
    try {
      const diff = await transport.call("checkpoint.diff", { checkpointId: checkpoint.id });
      if(transport!==get().transport||checkpoint.threadId!==get().activeThreadId||checkpoint.worktreeId!==get().activeWorktreeId)return;
      get().setInspectorTab("diff");
      set({
        checkpointDiffView: { checkpointId: checkpoint.id, turn: checkpoint.turn, summary: checkpoint.summary, diff },

        selectedDiffFile: diff.files.find(f=>f.path===path)?.path ?? diff.files[0]?.path ?? null,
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

  rollbackCheckpoint: async (threadId, checkpointId,expectedRevision) => {
    const { transport } = get();
    try {
      const res = await transport.call("checkpoint.rollback", { threadId, checkpointId,expectedRevision, truncateConversation: true });
      set({ checkpointDiffView: null });
      if (res.restoredThread) {
        set(s=>({threads:[res.restoredThread!, ...s.threads.filter(t=>t.id!==res.restoredThread!.id)]}));
        await get().selectThread(res.restoredThread.id);
      } else await get().loadThread(threadId);
      if (transport!==get().transport) return;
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

  commitChanges: async (worktreeId, message, reviewed, pushAfter = false) => {
    const { transport, activeNodeId } = get();
    if (!reviewed.indexTree || reviewed.worktreeId!==worktreeId || !reviewed.files.some(f=>f.staged)) return false;
    const key=JSON.stringify([activeNodeId,worktreeId]);
    const operationId=crypto.randomUUID();
    try {
      const expected = {branch:reviewed.branch,headSha:reviewed.headSha,indexTree:reviewed.indexTree};
      const c = await transport.call("git.commit", {worktreeId,message,expected,operationId},{timeoutMs:330000})
        .catch(async error=>{
          const op=await transport.call("git.operation",{operationId}).catch(()=>undefined);
          if(op?.state==="done" && op.result?.commitSha) return {commitSha:op.result.commitSha};
          throw error;
        });
      get().showToast(c.commitSha.slice(0,7)+" · Commit ✓","success");
      if (pushAfter) {
        set(s=>({pendingPush:{...s.pendingPush,[key]:{commitSha:c.commitSha,branch:reviewed.branch}}}));
        if (get().transport===transport) await get().retryPush(worktreeId);
      }
      if (get().transport===transport) void get().refreshWorktreeGit(worktreeId);
      return true;
    } catch (err) {
      if (transport===get().transport) {
        get().showToast(err instanceof Error ? err.message : String(err),"error");
        void get().refreshWorktreeGit(worktreeId);
      }
      return false;
    }
  },

  retryPush: async worktreeId=>{
    const {transport,activeNodeId,pendingPush}=get();
    const key=JSON.stringify([activeNodeId,worktreeId]);
    const pending=pendingPush[key];
    if(!pending) return;
    try {
      const result=await transport.call("git.push",{worktreeId,...pending,operationId:crypto.randomUUID()},{timeoutMs:330000});
      if(!result.pushed) throw new Error(result.output);
      set(s=>{
        const next={...s.pendingPush};
        if(next[key]===pending) delete next[key];
        return {pendingPush:next};
      });
      get().showToast(pending.commitSha.slice(0,7)+" · Push ✓","success");
      void get().refreshWorktreeGit(worktreeId);
    } catch(err) {
      if(transport===get().transport) get().showToast("Commit ✓ · Push "+String(err),"error");
    }
  },

  addNode: async (req) => {
    if(req.kind==="ssh" && platform.kind==="tauri"){
      if(platform.isMobileOS || !await get().ensureLocalConnection()) throw new Error("Configure SSH on the desktop host");
      const {transport}=get();
      const {target}=await transport.call("ssh.upsertTarget",{
        name:req.name,host:req.host||req.name,hostname:req.hostname||req.host||req.name,
        user:req.user||"root",port:req.port||22,identityFile:req.identityFile,proxyJump:req.proxyJump,
        controlMaster:true,autoBootstrap:req.autoBootstrap
      });
      const connection=await transport.call("ssh.connect",{targetId:target.id,autoBootstrap:req.autoBootstrap},{timeoutMs:120000});
      if(!connection.connected) throw new Error("SSH connection failed");
      await get().createPty({targetId:target.id,title:target.name});
      void get().refreshSshTargets();
      return [target.name+" · SSH ✓"];
    }
    const { transport } = get();
    const res = await transport.addNode(req);
    set({ nodes: transport.listNodes(), onboardingDismissed: true });
    get().selectNode(res.node.id);
    await get().refreshAll();
    get().showToast(`${res.node.name} (${res.node.host}) ✓`, "success");
    return res.logs;
  },

  removeNode: async (nodeId) => {
    const { transport } = get();
    try {
      if (platform.kind === "tauri") {
        await forgetDevice(nodeId);
      }
      await transport.removeNode(nodeId);
      set({ nodes: transport.listNodes() });
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  createWorktree: async ({ repoId, branch, baseBranch, targetId, runSetupCommands, trustSetup }) => {
    const { transport, access } = get();
    if (access === "view") return;
    const { worktree, setupLogs, setupTrustRequired } = await transport.call("worktree.create", {
      repoId,
      branch,
      baseBranch,
      targetId,
      runSetupCommands: runSetupCommands === true,
      trustSetup: trustSetup === true,
    });
    if (get().transport !== transport) return;
    try {
      await get().refreshAll();
      if (get().transport !== transport) return;
      await get().selectWorktree(worktree.id, true);
    } finally {
      if (get().transport === transport && !setupTrustRequired) {
        set({ newWorktreeOpen: false });
      }
    }
    if (get().transport !== transport) return;
    const zh = get().locale === "zh";
    if (setupTrustRequired) {
      get().showToast(
        zh
          ? "工作树已创建；请确认信任 prover.yaml 初始化命令"
          : "Worktree created; review & trust prover.yaml setup commands",
        "info",
      );
      return { worktreeId: worktree.id, setupTrustRequired };
    }
    const failed = setupLogs?.some(line => line.startsWith("[setup failed]"));
    get().showToast(failed
      ? (zh ? "工作树已创建，初始化脚本失败" : "Worktree created, setup failed")
      : (zh ? "已创建工作树 " : "Worktree created ") + branch, failed ? "error" : "success");
    return { worktreeId: worktree.id };
  },

  trustRepoSetup: async ({ repoId, sha256, worktreeId }) => {
    const { transport, access, locale } = get();
    if (access === "view") return;
    const res = await transport.call("repo.trustSetup", { repoId, sha256, worktreeId });
    if (get().transport !== transport) return;
    const zh = locale === "zh";
    const failed = res.setupLogs?.some(line => line.startsWith("[setup failed]"));
    set({ newWorktreeOpen: false });
    get().showToast(
      failed
        ? (zh ? "已信任配置，但初始化脚本执行失败" : "Setup trusted, but a command failed")
        : (zh ? "已信任 prover.yaml 并完成初始化" : "Trusted prover.yaml and completed setup"),
      failed ? "error" : "success",
    );
  },

  forkThread: async (threadId, messageId, opts) => {
    const {transport,access,locale} = get();
    if(access!=="control")return null;
    try {
      const {thread}=await transport.call("thread.fork",{threadId,messageId,sideChat:opts?.sideChat,title:opts?.title});
      if(get().transport!==transport)return null;
      await get().refreshAll();
      if(get().transport!==transport)return null;
      if (!opts?.sideChat) {
        if(get().activeThreadId!==threadId)return thread;
        await get().selectThread(thread.id);
        if (get().activeThreadId===thread.id) get().showToast(locale==="zh"?"已创建会话分支，工作区文件保持不变":"Branched chat. Workspace files unchanged.","success");
      }
      return thread;
    } catch(err) {
      if(get().transport===transport)get().showToast(err instanceof Error ? err.message : String(err),"error");
      return null;
    }
  },
  createThread: async (worktreeId, provider, model, profileId, first, reasoningEffort, instanceId) => {
    const { transport, access } = get();
    if (access === "view") return;
    if (!provider) {
      await get().selectWorktree(worktreeId, true);
      void get().refreshAgents();
      return;
    }
    try {
      const frozen=first?capture(worktreeId,undefined,first.attachments):undefined;
      const res = await transport.call("thread.create", { worktreeId, provider, model, profileId, instanceId, reasoningEffort, roleId:first?.roleId, policy: first?.policy ?? "auto", title:first && promptTitle(first) });
      if (get().transport !== transport) return;
      remember(get().activeNodeId,get().worktrees.find(w=>w.id===worktreeId)?.repoId,provider,model,profileId,reasoningEffort);
      if(first){
        try {
          const {accepted}=await transport.call("thread.prompt",{threadId:res.thread.id,text:first.text,mode:first.mode,attachments:first.attachments,grillMe:first.grillMe,context:frozen && {...frozen,threadId:res.thread.id}}, agentStartOptions);
          if(!accepted) throw new Error(get().locale==="zh"?"未发送，请重试":"Message not sent. Try again.");
        } catch(err) {
          if(get().transport!==transport)return;
          threadDrafts.set(JSON.stringify([get().activeNodeId,res.thread.id]),{...first,attachments:first.attachments??[]});
          get().showToast(err instanceof Error ? err.message : String(err),"error");
        }
      }
      if(get().transport!==transport)return;
      await get().refreshAll();
      if (get().transport === transport && (!first || (get().activeWorktreeId === worktreeId && !get().activeThreadId))) await get().selectThread(res.thread.id);
      return true;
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
    if (get().transport !== transport || get().activeNodeId !== activeNodeId) return res.session;
    const focus=get().activeWorktreeId === activeWorktreeId;
    if(focus) {
      if (typeof window !== "undefined" && window.innerWidth < 768) {
        get().setMobileTab("pty");
      } else {
        get().setInspectorTab("pty");
      }
    }
    set(s=>terminalTabs(
      focus ? {...s,activePtyId:res.session.id} : s,
      [...s.ptySessions.filter(p=>p.id!==res.session.id),res.session],transport
    ));
    return res.session;
  },

  killPty: async (sessionId) => {
    const { transport } = get();
    if(get().ptySessions.find(p=>p.id===sessionId)?.status==="running")await transport.call("pty.kill",{sessionId});
    if(get().transport!==transport)return;
    forgetTerminal(transport,sessionId);
    set(s=>terminalTabs(s,s.ptySessions,transport));
  },

  forwardPort: async (opts) => {
    const { transport } = get();
    const scope=scopeOf(get());
    const res = await transport.call("port.forward", opts);
    if(get().transport!==transport || scopeOf(get())!==scope)return;
    get().setInspectorTab("ports");
    set((s) => ({
      portForwards: [...s.portForwards, res.forward],
      activePortId: res.forward.id,

    }));
    get().openPortPreview(res.forward.id);
    get().showToast(`:${res.forward.remotePort} → localhost:${res.forward.localPort}`, "success");
  },

  closePort: async (id) => {
    const { transport } = get();
    await transport.call("port.unforward", { id });
    if(get().transport!==transport)return;
    const docs=useDocuments.getState();
    for (const tab of docs.tabs) if(tab.kind==="port" && tab.portId===id && tab.scope===scopeOf(get()))docs.close(tab.id);
    set((s) => {
      const next = s.portForwards.filter((p) => p.id !== id);
      const neighbor=next.find(p=>p.status!=="closed"&&(!p.worktreeId||p.worktreeId===s.activeWorktreeId));
      return {
        portForwards: next,
        inspectorTab: !neighbor && s.inspectorTab==="ports" ? "files" : s.inspectorTab,
        activePortId: s.activePortId === id ? (neighbor?.id ?? null) : s.activePortId,
      };
    });
  },
}));

export function useT() {
  const locale = useWorkbenchStore((s) => s.locale);
  return (key: I18nKey) => translate(locale, key);
}
