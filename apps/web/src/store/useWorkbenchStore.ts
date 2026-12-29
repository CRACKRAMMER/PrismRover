import { coordinatorAddress } from "./hostPreferences.logic";
import { leaveSettings } from "./settingsTransitions";
import { syncNotice } from "@/transport/syncRecovery.logic";
import {commandScope} from "./commandCatalog.logic";
import { commitSnapshot, reviewIdentity, sameSnapshot, type WorkspaceDiff } from "@/components/inspector/gitReview.logic";
import { decisionOwner, isDelegatedThread } from "@/components/canvas/needsYou.logic";
import { applyThreadMark, approvalMetadata, applyDecision, decisionReceipt, pendingChanged, applyDecisionCommit, reconcileDecisions, reconcileThread, reconcileThreads, mergeHistory, historyCursor } from "./threadSnapshot.logic";
import { listenForGroups } from "./groupDirectory";
import {hasDeviceExcerpt, loadDeviceExcerpts, sentExcerpts} from "./referenceRelay";
import {linkedFolders,folderName} from "./folders";
import { connectedHost, startupSelection } from "./hostStatus.logic";
import { installAttention, useAttention } from "./attention";
import { refreshCatalog } from "./pluginEvents";
import {capture} from "@/platform/runtime";
import { hasGit,product } from "@/platform/workspaces";
import {terminalTabs as filterTerminalTabs,forgetTerminal,reconcileTerminals,rememberTerminalExit,terminalStatus} from "./terminalTabs";
import {markNewTerminal, terminalKey, preference, useTerminalViews} from "./terminalViews";
import type {Desk} from "@prism-rover/protocol";
import {busyProject,isVirtualThread,projectList,markProject,type ProjectState} from "./projects";
import { useClosedTabsStore } from "./closedTabsStore";
import {
  applyThreadEvent,
  supersededStatus,
  normalizeSearchFiles,
  partitionSessions,
  afterDeskRefresh,
  resolveThreadTitle,
} from "./threadEvents.logic";
export { normalizeSearchFiles };
import { useStreamingStore } from "./useStreamingStore";
import {scopeOf,useDocuments,nextTabId} from "./documents";
import { canRestoreDocument, changeWorkspace, rememberWorkspace, validWorkspaceTool } from "./workspaceViews";
import {LocalDrafts, remember} from "./persistent";
import { threadDrafts } from "./threadDrafts";
import { decisionEventFromLookup } from "./decisionRecovery.logic";
import { withdrawalRecorded } from "./withdrawal.logic";
import { promptReceipt, submissionId, type Submission } from "./submission.logic";
import { CommandIntentTracker } from "./commandIntents";
import {receiverOf} from "./sideChat.logic";
const commandIntents = new CommandIntentTracker();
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
  DoctorReport,
  GitDiffResult,
  GitStatusResult,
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
  ThreadHandoffStatus,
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
import { navigationTarget, type AutomationsTab, type WorkspaceView, type WorkspaceViewInput } from "./navigation.logic";
export type { AutomationsTab, WorkspaceView, WorkspaceViewInput } from "./navigation.logic";
const desktopWorkspace = () => typeof window !== "undefined" && !!window.matchMedia?.("(min-width: 768px)").matches;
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
export type SettingsTab =
  | "general"
  | "models"
  | "skills"
  | "policy"
  | "host"
  | "doctor"
  | "sessions"
  | "schedules"
  | "shortcuts"
  | "extensions"
  | "agents"
  | "appearance"
  | "profiles"
  | "guardrails"
  | "coord"
  | "ssh"
  | (string & {});

export interface ToastMessage {
  id: number;
  kind: "info" | "success" | "error";
  text: string;
}

const PREFIX_STORAGE_KEY = "prismrover.workbenchPrefix";

// Even reading the storage getter can throw when the WebView blocks it.
// This fallback is only for display preferences, never for credentials.
function readPreference(key: string) {
  try { return window.localStorage.getItem(key); } catch { return null; }
}

function writePreference(key: string, value: string) {
  if (typeof window === "undefined") return;
  try { window.localStorage.setItem(key, value); } catch {
    window.dispatchEvent(new Event("rover-preference-failed"));
  }
}

function readStoredPrefix(): string {
  const raw = readPreference(PREFIX_STORAGE_KEY)?.trim();
  if (raw && raw.length === 1) return raw;
  return "!";
}

export interface WorkbenchState {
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
  receiptScope?:string;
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
  decisionListsStale: boolean;
  questions: QuestionRequest[];
  agentCommands: AgentCommandItem[];
  agentCommandScope?: string;
  policyRestartBanner: { threadId: string; reason: string } | null;
  gitStatus: Record<string, GitStatusResult>;
  gitDiff: Record<string, WorkspaceDiff>;
  gitFailures: Record<string, "status"|"diff"|"drift"|undefined>;
  checkpointDiffView: { checkpointId: string; turn: number; summary: string; diff: GitDiffResult } | null;
  ptySessions: PtySession[];
  activePtyId: string | null;
  portForwards: PortForward[];
  activePortId: string | null;

  // Settings / Coord / Profiles / SSH / Diff
  agents: AgentInfo[];
  providerInstances: ProviderInstance[];
  providersRevision: number;
  skillsRevision: number;
  canManageAgents: boolean;
  agentError: string | null;
  scanningAgents: boolean;
  refreshAgents: (refresh?: boolean) => Promise<void>;
  refreshProviderInstances: (driver?: string) => Promise<void>;
  upsertProviderInstance: (
    instance: Omit<ProviderInstance, "id"> & { id?: string },
  ) => Promise<{ instance: ProviderInstance; catalogOnly: boolean }>;
  deleteProviderInstance: (id: string, expectedUpdatedAt?: string) => Promise<void>;
  probeDoctor: (refresh?: boolean) => Promise<DoctorReport>;
  apiProfiles: ApiProfile[];
  profileStoreLocked: boolean;
  coordUrl: string;
  sshTargets: SshTargetConfig[];
  diffIgnoreWhitespace: boolean;
  setDiffIgnoreWhitespace: (ignore:boolean)=>void;
  diffScope: DiffScope;
  lastDiagnosis: NetworkDiagnosis | null;

  // UI & Layout (Codex-Minimal: Inspector collapsed by default, explicit closable tabs)
  workspaceView: WorkspaceView;
  automationsTab: AutomationsTab;
  roverOpen: boolean;
  roverTab: "chat" | "context";
  projectBeforeRover?: string | null;
  sidebarCollapsed: boolean;
  inspectorOpen: boolean;
  layoutMode: LayoutMode;
  inspectorTab: InspectorTab;
  openInspectorTabs: InspectorTab[];
  diffViewMode: DiffViewMode;
  selectedDiffFile: string | null;
  openBrowser:(url?:string)=>void;
  openDelegation: (threadId: string, label: string) => void;
  openPlan:(turn:number,title:string,opts?:{preserveFocus?:boolean})=>void;
  openPortPreview:(id:string)=>void;
  openLocalFile:(file:File)=>void;
  mobileTab: MobileTab;
  mobileDrawerOpen: boolean;

  // Thread activity & stall watchdog
  handoffs: Record<string, ThreadHandoffStatus>;
  stalledThreads: Record<string, { turn: number; silentSec: number }>;

  // Modals
  cmdKOpen: boolean;
  addNodeOpen: boolean;
  starterRevision?: number;
  navigatorRequest?: {mode: import("@/components/modals/projectNavigator.logic").JumpMode; worktreeId:string|null};
  branchIntent?: {repoId:string;branch:string};
  adoptOpen: boolean;
  newWorktreeOpen: boolean;
  nodeManagerOpen: boolean;
  handoffOpen: boolean;
  settingsOpen: boolean;
  archiveReturn?: string;
  settingsTab: SettingsTab;
  settingsIndex: boolean;
  diagnosticsOpen: boolean;

  toast: ToastMessage | null;

  // Lifecycle, Local-First & Remote Control Actions
  boot: () => Promise<void>;
  probeLocalEnv: () => Promise<LocalEnvReport>;
  ensureLocalConnection: (env?: LocalEnvReport) => Promise<boolean>;
  openLocalRepository: (repoPath: string, preferredProvider?: AgentProvider) => Promise<void>;
  toggleRemoteControl: (enable: boolean, address?: string) => Promise<void>;
  setOnboardingDismissed: (v: boolean) => void;
  refreshAll: () => Promise<void>;
  refreshWorktreeGit: (
    worktreeId: string,
    opts?: { forceDiff?: boolean },
  ) => Promise<void>;
  loadThread: (threadId: string) => Promise<void>;

  // Appearance & Preferences
  setLocale: (locale: Locale) => void;
  toggleLocale: () => void;
  setThemePreference: (pref: ThemePreference) => void;
  setWorkbenchPrefix: (prefix: string) => void;

  // Selection & UI Actions
  selectNode: (nodeId: string, automatic?: boolean) => Promise<void>;
  selectThread: (threadId: string) => Promise<void>;
  selectWorktree: (worktreeId: string, overview?:boolean) => Promise<void>;
  setSidebarCollapsed: (v: boolean) => void;
  setWorkspaceView: (view: WorkspaceViewInput, roverTab?: "chat" | "context") => void;
  setAutomationsTab: (tab: AutomationsTab) => void;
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
      | "adoptOpen"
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
  deleteApiProfile: (id: string, expectedUpdatedAt?:string) => Promise<void>;
  testApiProfile: (id: string) => Promise<{ ok: boolean; rttMs: number; statusCode: number; modelListed?:boolean; message: string }>;
  probeApiProfileModels: (params: {
    id?: string;
    protocol?: ApiProfileProtocol;
    baseUrl?: string;
    apiKey?: string;
  }) => Promise<{ ok: boolean; models: string[]; message: string; rttMs: number; endpoint?: string }>;
  setCoordUrl: (url: string) => boolean;
  refreshSshTargets: () => Promise<void>;
  manageRemoteSsh: (targetId: string, action: "status" | "upgrade" | "stop" | "clean") => Promise<string>;
  runNetworkDiagnostics: (stunAddr?: string) => Promise<NetworkDiagnosis>;
  showToast: (text: string, kind?: ToastMessage["kind"]) => void;
  clearToast: () => void;

  // Domain RPC Actions (Prompt, Commands, File Index, Questions, Policies)
  renameThread: (threadId: string, title: string) => Promise<boolean>;
  sendPrompt: (text: string, mode: "plan" | "execute", attachments?: ContextAttachment[], grillMe?:boolean, submission?:Submission, retry?:boolean) => Promise<boolean>;
  editRequest?: {threadId:string; event:ThreadEvent<"user_message">};
  grillDraft: {threadId:string} | null;
  answerQuestion: (questionId: string, answers: Record<string, string[]>, cancelled?: boolean) => Promise<void>;
  refreshAgentCommands: () => Promise<void>;
  searchWorktreeFiles: (query: string) => Promise<Array<{ path: string; size?: number; folderId?:string;label?:string }>>;
  cancelTurn: (threadId?: string) => Promise<void>;
  resolvePermission: (permissionId: string, decision: PermissionDecision, reason?: string) => Promise<void>;
  handoffToTerminal: (threadId: string) => Promise<void>;
  setThreadPolicy: (threadId: string, policy: PermissionPolicy) => Promise<void>;
  restartThreadRuntime: (threadId: string) => Promise<void>;
  dismissPolicyRestart: () => void;
  handoffThread: (threadId: string, toProvider: AgentProvider, toModel?: string, instructions?: string, toProfileId?: string, toReasoningEffort?: string, toRoleId?:string, toInstanceId?:string) => Promise<boolean>;
  viewCheckpointDiff: (checkpoint: Checkpoint, path?: string) => Promise<void>;
  clearCheckpointDiff: () => void;
  rollbackCheckpoint: (
    threadId: string,
    checkpointId: string,
    expectedRevision: string,
    opts?: { truncateConversation?: boolean },
  ) => Promise<void>;

  // Git Actions
  stageFiles: (worktreeId: string, opts: { paths?: string[]; all?: boolean; unstage?: boolean }) => Promise<void>;
  draftCommitMessage: (worktreeId: string) => Promise<{ message: string }>;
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
    issueSource?: Pick<import("@prism-rover/protocol").ExternalIssue,"provider"|"key">;
  }) => Promise<{
    worktreeId: string;
    setupTrustRequired?: { repoId: string; sha256: string; commands: string[] };
  } | void>;
  trustRepoSetup: (opts: { repoId: string; sha256: string; worktreeId?: string }) => Promise<void>;
  forkThread: (threadId:string, messageId?:string, opts?: { sideChat?: boolean; title?: string })=>Promise<Thread | null>;
  createThread: (worktreeId: string, provider?: AgentProvider, model?: string, profileId?: string, first?: {submission?:Submission; retry?:boolean; background?:boolean;roleId?:string;text:string; doc?:import("@tiptap/core").JSONContent; attachments?:ContextAttachment[]; grillMe?:boolean; mode:"plan"|"execute"; policy?:PermissionPolicy}, reasoningEffort?: string, instanceId?: string) => Promise<boolean | void>;
  createPty: (opts?: { worktreeId?: string; keepSelection?: boolean; ssh?: {targetId:string; connectionId:string}; title?: string }) => Promise<PtySession>;
  closePtyTab: (sessionId:string)=>void;
  refreshPorts: () => Promise<void>;
  forwardPort: (opts: { targetId: string; worktreeId?: string; remoteHost?: string; remotePort: number; localPort?: number; label?: string; shareWithDevices?: boolean }) => Promise<void>;
  closePort: (id: string) => Promise<void>;
}

function terminalTabs(state:Pick<WorkbenchState,"activeNodeId"|"activePtyId"|"ptySessions">, sessions:PtySession[],transport:RoverTransport){
  const {prefs}=useTerminalViews.getState();
  return filterTerminalTabs(state,sessions,transport,p=>prefs[terminalKey(state.activeNodeId,p.id)]==="pinned");
}

let unsubs: Array<() => void> = [];
let toastTimer: ReturnType<typeof setTimeout> | undefined;
let toastSeq = 0;
let checkpointViewSeq = 0;
let agentCommandSeq = 0;

const FS_DEBOUNCE_MS = 350;
const fsDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
const gitRefreshInFlight = new Map<string, Promise<void>>();
const gitRefreshPending = new Set<string>();
const gitRefreshForceDiffPending = new Set<string>();

function clearFsRefreshState() {
  for (const timer of fsDebounceTimers.values()) clearTimeout(timer);
  fsDebounceTimers.clear();
  gitRefreshInFlight.clear();
  gitRefreshPending.clear();
  gitRefreshForceDiffPending.clear();
}

function clearSubs() {
  for (const fn of unsubs) fn();
  unsubs = [];
  clearFsRefreshState();
}

function attachTransportListeners(
  transport: RoverTransport,
  get: () => WorkbenchState,
  set: (partial: Partial<WorkbenchState> | ((s: WorkbenchState) => Partial<WorkbenchState>)) => void,
) {
  clearSubs();
  unsubs.push(listenForGroups(transport),installAttention(transport,()=>get().locale, nodeId => {
    const before = get();
    const scope = disclosureEpoch;
    if (before.activeNodeId !== nodeId) return;
    return page => {
      const current = get();
      if (scope !== disclosureEpoch || before.transport !== current.transport || current.activeNodeId !== nodeId) return;
      if (!page) { set({ decisionListsStale: true }); return; }
      const permissions = reconcileDecisions(before.permissions, current.permissions, page.permissions);
      const questions = reconcileDecisions(before.questions, current.questions, page.questions);
      set({ permissions, questions, decisionListsStale: false });
      withActiveStore(nodeId,v=>v.applyNeedsYou(page.alerts ?? [], !page.alerts));
      // Only reload the selected timeline when a decision changed while hidden.
      const active = current.activeThreadId;
      if (active && (pendingChanged(active, current.permissions, permissions)
        || pendingChanged(active, current.questions, questions))) {
        void current.loadThread(active).catch(() => {
          if (get().transport === before.transport) set({ decisionListsStale: true });
        });
      }
    };
  }));
  unsubs.push(transport.on("plugin.catalogChanged", (change,meta) => {
    const s=get();
    // Listeners sit on the multiplexed connection. s.transport is the
    // active host's bound wrapper and has a different object identity.
    if (s.activeNodeId !== meta.nodeId || s.access !== "control") return;
    const project=s.worktrees.find(w=>w.id===s.activeWorktreeId)?.repoId;
    refreshCatalog(change.revoked && (!change.project || change.project===project) ? change.id : undefined);
  }));
  unsubs.push(transport.on("folders.changed",(_,meta)=>{if(meta.nodeId===get().activeNodeId)void get().refreshAll()}));
  unsubs.push(transport.on("desk.changed",(_,meta)=>{if(meta.nodeId===get().activeNodeId)void get().refreshDesk()}));
  unsubs.push(
    transport.on("providers.updated", (_, meta) => {
      if (meta.nodeId !== get().activeNodeId) return;
      set((s) => ({ providersRevision: s.providersRevision + 1 }));
      void get().refreshApiProfiles();
      void get().refreshAgents(false);
      void get().refreshProviderInstances();
    }),
  );
  unsubs.push(transport.on("thread.markChanged", (mark, meta) => {
    // This subscription belongs to the multi-host transport, while the
    // current connection is its host-specific facade.
    if (meta.nodeId !== get().activeNodeId) return;
    set(s => ({
      threads: applyThreadMark(s.threads, mark),
      hiddenThreads: applyThreadMark(s.hiddenThreads, mark),
    }));
  }));
  let latestLease = 0;
  unsubs.push(transport.on("thread.handoffChanged", ({ threadId }, meta) => {
    const host = get().transport;
    if (meta.nodeId !== get().activeNodeId || threadId !== get().activeThreadId) return;
    const id = ++latestLease;
    void host.call("thread.handoffStatus", { threadId }).then((lease) => {
      if (id !== latestLease || host !== get().transport || lease.threadId !== threadId ||
          meta.nodeId !== get().activeNodeId || threadId !== get().activeThreadId) return;
      set((s) => ({ handoffs: { ...s.handoffs, [threadId]: lease } }));
    }).catch(() => { /* Reconnect reloads the authoritative snapshot. */ });
  }));
  unsubs.push(transport.on("skills.updated", (_, meta) => {
    if (meta.nodeId !== get().activeNodeId) return;
    set((s) => ({ skillsRevision: s.skillsRevision + 1, agentCommands: [], agentCommandScope: undefined }));
    void get().refreshAgentCommands();
  }));
  unsubs.push(transport.on("agent.commandsChanged", ({threadId}, meta) => {
    if (meta.nodeId === get().activeNodeId && threadId === get().activeThreadId) void get().refreshAgentCommands();
  }));
  unsubs.push(transport.on("agent.providersChanged", (_, meta) => {
    if (meta.nodeId === get().activeNodeId) void get().refreshAgents();
  }));
  unsubs.push(transport.on("device.accessChanged", ({access}, meta) => {
    if (meta.nodeId === get().activeNodeId) {
      accessEpoch++;
      const scope = ++disclosureEpoch;
      const control = access === "control";
      set(s=>({ access: control ? "control" : "view", permissions:s.permissions.map(approvalMetadata) }));
      if (control) {
        const before = get();
        void before.transport.call("permission.list",{status:"pending"}).then(page=>{
          if (scope !== disclosureEpoch || before.transport !== get().transport || get().activeNodeId !== meta.nodeId) return;
          set(s=>({ permissions:reconcileDecisions(before.permissions,s.permissions,page.permissions) }));
        }).catch(()=>{
          if (scope === disclosureEpoch && before.transport === get().transport) set({decisionListsStale:true});
        });
      }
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
      } else if (connectionState.phase === "closed") {
        const message = syncNotice(connectionState.lastError, get().locale === "zh");
        if (message) get().showToast(message, "error");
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
        disclosureEpoch++;
        set(s=>({access:"view", permissions:s.permissions.map(approvalMetadata)}));
      }
      const saved = startupSelection(nodes, startupHost);
      if(saved) {
        startupHost=undefined;
        void get().selectNode(saved,true);
      } else if (!active || !nodes.some(n => n.id === active)) {
        const next = nodes.find(n => n.status === "online"&& n.kind!=="ssh");
        if (next) void get().selectNode(next.id,true);
        else if (active && !nodes.length) set({ ...emptyHost(), activeNodeId: null, transport: initialTransport });
      }
    }),
  );

  if (transport instanceof WsRoverTransport || transport instanceof LiveRoverTransport) {
    unsubs.push(
      transport.onResync((nodeId) => {
        useAttention.getState().resync?.(nodeId);
        if(get().activeNodeId === nodeId) void get().refreshAll();
      }),
    );
  }

  unsubs.push(
    transport.on("thread.event", ({ event }, meta) => {
      if (meta.nodeId !== get().activeNodeId) return;
      const tid = event.threadId;
      if (supersededStatus(event,get().threads)) return;
      if (
        event.kind === "status_changed" &&
        tid !== "rover_main" &&
        !get().threads.some((t) => t.id === tid)
      ) {
        void get().refreshAll();
      }
      if (event.kind === "assistant_delta") {
        const { messageId, delta, done } = event.payload;
        useStreamingStore.getState().appendDelta(tid, messageId, delta, done);
        if (get().stalledThreads[tid]) {
          set((s) => {
            if (!s.stalledThreads[tid]) return s;
            const nextStalled = { ...s.stalledThreads };
            delete nextStalled[tid];
            return { stalledThreads: nextStalled };
          });
        }
        return;
      }

      if (
        event.kind === "assistant_message" ||
        event.kind === "error" ||
        (event.kind === "status_changed" && event.payload.current !== "working")
      ) {
        useStreamingStore.getState().clearDelta(tid);
      }

      set((s) => {
        const update = applyThreadEvent(s, event);
        if (!update) return s;
        const receipt = decisionReceipt(event);
        if (receipt?.kind === "permission") return {...update, permissions: applyDecision(s.permissions, receipt.row)};
        if (receipt?.kind === "question") return {...update, questions: applyDecision(s.questions, receipt.row)};
        return update;
      });
      if (event.kind==="status_changed" && get().threads.some(t=>t.id===tid && t.lifecycle==="archived")) {
        // Deferred archive completed without another desk.edit RPC.
        void get().refreshDesk();
      }

      // A live checklist stays inline. Only a real proposal opens a document,
      // once, while the recipient is still selected. Never steal editor focus.
      const stAfter = get();
      const proposal = event.kind === "assistant_message" && event.payload.isPlan
        ? event.payload.text
        : event.kind === "reasoning" && event.payload.phase === "plan"
          ? event.payload.content
          : "";
      if (
        proposal?.trim() &&
        stAfter.activeThreadId === tid &&
        desktopWorkspace() &&
        (stAfter.threads.find(t => t.id === tid)?.turnCount ?? 0) <= event.turn
      ) {
        const zh = stAfter.locale === "zh";
        const rawHeading = proposal.trim().split("\n")[0]?.replace(/^#+\s*/, "") ?? "";
        const label =
          (zh ? "计划 " : "Plan ") +
          event.turn +
          (rawHeading ? " · " + rawHeading.slice(0, 56) : "");
        stAfter.openPlan(event.turn, label, { preserveFocus: true });
      }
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
    transport.on("permission.requested", (payload, meta) => {
      const permission=payload?.permission;
      if (!permission?.id||!permission.threadId||meta.nodeId !== get().activeNodeId) return;
      set((s) => {
        const nextPerms = applyDecision(s.permissions,permission);
        return { permissions: nextPerms };
      });
    }),
  );

  unsubs.push(
    transport.on("permission.resolved", (payload, meta) => {
      const permission=payload?.permission;
      if (!permission?.id||!permission.threadId||meta.nodeId !== get().activeNodeId) return;
      set((s) => {
        const nextPerms = applyDecision(s.permissions,permission);
        return {
          permissions: nextPerms,
          threads: applyDecisionCommit(s.threads,permission.threadId,payload.commit),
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
    transport.on("question.requested", (payload, meta) => {
      const question=payload?.question;
      if (!question?.id||!question.threadId||meta.nodeId !== get().activeNodeId) return;
      set((s) => ({
        questions: applyDecision(s.questions,question),
      }));
    }),
  );

  unsubs.push(
    transport.on("question.resolved", (payload, meta) => {
      const question=payload?.question;
      if (!question?.id||!question.threadId||meta.nodeId !== get().activeNodeId) return;
      set((s) => ({
        threads: applyDecisionCommit(s.threads,question.threadId,payload.commit),
        questions: applyDecision(s.questions,question),
      }));
    }),
  );

  // Subscriptions belong to the multi-host transport. Async imports must bind
  // to the active per-host facade at receipt time, not the shared transport.
  const withActiveStore = (nodeId: string, apply: (v2: ReturnType<typeof import("./useV2Store").useV2Store.getState>) => void) => {
    const bound = get().transport;
    if (nodeId !== get().activeNodeId) return;
    void import("./useV2Store").then(({ useV2Store }) => {
      if (bound === get().transport && nodeId === get().activeNodeId) apply(useV2Store.getState());
    });
  };
  unsubs.push(
    transport.on("needsYou.updated", (payload, meta) =>
      withActiveStore(meta.nodeId, v => v.applyNeedsYou(payload?.items,payload?.stale))),
    transport.on("verification.updated", (report, meta) =>
      withActiveStore(meta.nodeId, v => v.applyVerificationReport(report))),
    transport.on("racing.updated", (session, meta) =>
      withActiveStore(meta.nodeId, v => v.applyRacingSession(session))),
    transport.on("port.changed", (_,meta) => {
      if (meta.nodeId === get().activeNodeId) void get().refreshPorts();
    }),
    transport.on("port.discovered", ({ ports }, meta) =>
      withActiveStore(meta.nodeId, v => v.applyDiscoveredPorts(ports))),
    transport.on("usage.updated", (entry, meta) =>
      withActiveStore(meta.nodeId, v => v.applyUsageUpdated(entry))),
    transport.on("rateLimit.updated", (status, meta) =>
      withActiveStore(meta.nodeId, v => v.applyRateLimitStatus(status))),
  );

  unsubs.push(
    transport.on("fs.changed", ({ worktreeId }, meta) => {
      if (meta.nodeId !== get().activeNodeId) return;
      const prev = fsDebounceTimers.get(worktreeId);
      if (prev) clearTimeout(prev);
      const timer = setTimeout(() => {
        fsDebounceTimers.delete(worktreeId);
        void get().refreshWorktreeGit(worktreeId);
      }, FS_DEBOUNCE_MS);
      fsDebounceTimers.set(worktreeId, timer);
    }),
  );

  unsubs.push(transport.on("pty.changed", ({session},meta) => {
    if (meta.nodeId !== get().activeNodeId || !product.features.terminal) return;
    set(s=>terminalTabs(s,s.ptySessions.some(p=>p.id===session.id)?
      s.ptySessions.map(p=>p.id===session.id?session:p):[...s.ptySessions,session],s.transport));
  }));
  unsubs.push(
    transport.on("pty.exit", ({ sessionId, exitCode, exitedAt }, meta) => {
      if (meta.nodeId !== get().activeNodeId) return;
      rememberTerminalExit(get().transport,get().activeNodeId,sessionId,{exitCode,exitedAt});
      set(s=>terminalTabs(s,s.ptySessions.map(p=>p.id===sessionId ? {...p,status:"exited",exitCode,exitedAt}:p),s.transport));
    }),
  );
}

let scanId = 0;
// Permission pushes and host changes invalidate pending role lookups.
let accessEpoch = 0;
// Unlike accessEpoch this changes only on a role/connection boundary.
// Overlapping ordinary refreshes must not invalidate a foreground read.
let disclosureEpoch = 0;
let portEpoch = 0;
let workbenchSnapshot = 0;
let appliedSnapshot = 0;
let nextLoad = 0;
const lastLoad = new Map<string, number>();
// Let the host finish its bounded Codex/ACP handshake and return an explicit
// rejection before the client gives up. These requests are never replayed.
const agentStartOptions = { timeoutMs: 75_000 };
function profileTransport(s: WorkbenchState): RoverTransport {
  if (!s.canManageAgents || !s.activeNodeId) throw Error("API configuration is managed on the host");
  if (s.profileStoreLocked) throw Error("Check the host keyring and profile metadata before editing API settings.");
  return s.transport;
}

const emptyCatalog = {
  agents: [], providerInstances: [], providersRevision: 0, skillsRevision: 0, canManageAgents: false, agentError: null, scanningAgents: false,
};

export const initialTransport = new LiveRoverTransport();

// The native controller knows which sidecar it launched. The isolated
// browser harness uses the WebSocket fallback, which has no sidecar id.
export function ownsActiveHost(s: WorkbenchState):boolean {
  return !!s.activeNodeId && s.canManageAgents && !platform.isMobileOS && (
    s.activeNodeId===initialTransport.localId ||
    (platform.kind!=="tauri" && s.nodes.some(n=>n.id===s.activeNodeId && n.linkKind==="local"))
  );
}
const lastSelection = new LocalDrafts<{activeWorktreeId: string; activeThreadId: string | null}>(
  "selection", v=>typeof v.activeWorktreeId==="string" && (v.activeThreadId===null || typeof v.activeThreadId==="string"),
);
const sessionList = partitionSessions;
const lastHost=new LocalDrafts<{node:string}>("selection.host",v=>typeof v.node==="string"&&v.node.length>0);
let startupHost: {saved?:string} | undefined;
function rememberHost(node:string){
  startupHost=undefined;
  if(lastHost.get("recent")?.node!==node)lastHost.set("recent",{node});
}

function emptyHost(): Partial<WorkbenchState> {
  return {
    ...emptyCatalog, receiptScope:undefined, roverOpen:false, roverTab:"chat" as const, projectBeforeRover:undefined,
    folderLinks:[],folderTargets:[],repos: [], archivedProjects:[], removedProjects:[], worktrees: [], threads: [], activeThreadId: null, activeWorktreeId: null,
    threadEvents: {}, streamingDeltas: {}, handoffs: {}, stalledThreads: {}, checkpoints: {}, permissions: [], questions: [], decisionListsStale:false,
    desk:undefined,hiddenThreads:[],grillDraft:null,editRequest:undefined, agentCommands: [], agentCommandScope: undefined, gitStatus: {}, gitDiff: {}, gitFailures: {}, checkpointDiffView: null,
    ptySessions: [], activePtyId: null, portForwards: [], activePortId: null,
    apiProfiles: [], profileStoreLocked: false, sshTargets: [], selectedDiffFile: null,
    openInspectorTabs: [], inspectorOpen: false,
    policyRestartBanner: null,
    navigatorRequest: undefined, branchIntent: undefined, adoptOpen: false, newWorktreeOpen: false, handoffOpen: false, archiveReturn: undefined,
  };
}

function mergeThreadReply(s: WorkbenchState, reply: Thread, before?: Thread) {
  return s.threads.map(t => {
    if (t.id !== reply.id) return t;
    const fresh = reconcileThread(reply, t, before !== t);
    return { ...fresh, title: resolveThreadTitle(fresh, s.desk) };
  });
}

// Bind the clicked request to its own thread (possibly a delegated worker),
// never the currently displayed parent. No grant is queued while offline.
function decisionSubmission(s:WorkbenchState, row?:PermissionRequest | QuestionRequest) {
  const target=s.threads.find(t=>t.id===row?.threadId);
  if(!connectedHost(s) || !row || row.status!=="pending" || !target ||
      row.worktreeId!==target.worktreeId || !s.receiptScope || s.access!=="control" ||
      ("redacted" in row && row.redacted)) {
    throw new Error(s.locale==="zh"?"此请求已变化或主机不可用，请刷新待办。":"Request changed or host offline. Refresh pending items.");
  }
  const id=Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,"0")).join("");
  return { decisionId:"choice_"+id, expected:{
    threadId:row.threadId,worktreeId:row.worktreeId,createdAt:row.createdAt,
    turn:target.turnCount,receiptScope:s.receiptScope,
  }};
}

// If the reply was lost the host may already have delivered the choice.
// Reconcile the originating thread, never replay a decision on a guess.
async function reconcileDecisionReply(
  get: () => WorkbenchState,
  set: (change:(s: WorkbenchState) => Partial<WorkbenchState>)=>void,
  before: WorkbenchState, scope:number, submission:ReturnType<typeof decisionSubmission>|undefined,
  kind: "question"|"permission", id: string, error?: unknown,
) {
  const live = () => get().transport===before.transport && get().activeNodeId===before.activeNodeId &&
    scope===disclosureEpoch && get().receiptScope===before.receiptScope;
  if(!live()) return;
  const original=(kind==="question"?before.questions:before.permissions).find(q=>q.id===id);
  if(original && submission) {
    const recorded=()=>get().threadEvents[original.threadId]?.find(event=>{
      const result=decisionReceipt(event);
      return result?.kind===kind && result.row.id===id && result.row.createdAt===original.createdAt;
    });
    if(!recorded() && connectedHost(get()) && get().access==="control"){
      const receipt = await before.transport.call("command.lookup", {commandId:submission.decisionId}).catch(()=>undefined);
      if(!live())return;
      const event=receipt && decisionEventFromLookup(receipt, submission, kind, original);
      if(event && !recorded()){
        const tid=original.threadId;
        set(s=>{
          if(!s.threads.some(t=>t.id===tid && t.worktreeId===original.worktreeId))return {};
          const pending=kind==="question"?s.questions:s.permissions;
          if(pending.some(d=>d.id===id && (d.threadId!==tid || d.createdAt!==original.createdAt)))return {};
          const threadEvents={...s.threadEvents,[tid]:mergeHistory([event],s.threadEvents[tid])};
          return event.kind==="question_resolved"
            ? {threadEvents,questions:applyDecision(s.questions,event.payload.question)}
            : {threadEvents,permissions:applyDecision(s.permissions,event.payload.permission)};
        });
      }
    }
    if(!recorded()) {
      try { await get().loadThread(original.threadId); }
      catch { /* keep the pending card if the host is unavailable */ }
    }
    if(!live()) return;
    const event=recorded();
    const result=event && decisionReceipt(event);
    if(result){
      if (error !== undefined && before.activeNodeId) useAttention.getState().settled?.(before.activeNodeId, result.kind, result.row);
      return;
    }
  }
  if(error===undefined)return;
  const message=error instanceof Error ? error.message : String(error);
  const zh=get().locale==="zh";
  get().showToast(zh && message.includes("Decision could not be saved")
    ? "未能保存处理结果，请检查待办后重试。" : message,"error");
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

  locale: readPreference("prismrover.locale") === "en" ? "en" : "zh",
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
  handoffs: {}, stalledThreads: {},
  checkpoints: {},
  permissions: [],
  questions: [],
  decisionListsStale:false,
  agentCommands: [],
  policyRestartBanner: null,
  pendingPush: {},
  gitStatus: {},
  gitDiff: {},
  gitFailures: {},
  checkpointDiffView: null,
  ptySessions: [],
  activePtyId: null,
  portForwards: [],
  activePortId: null,
  apiProfiles: [], profileStoreLocked: false,
  coordUrl: coordinatorAddress(readPreference("prismrover.coordUrl") ?? "") ?? "",
  sshTargets: [],
  diffIgnoreWhitespace: false,
  diffScope: "base",
  lastDiagnosis: null,

  workspaceView: "chat",
  automationsTab: "runs",
  roverOpen: false,
  roverTab: "chat",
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
  adoptOpen: false,
  newWorktreeOpen: false,
  nodeManagerOpen: false,
  handoffOpen: false,
  settingsOpen: false,
  settingsTab: "general",
  settingsIndex: false,
  diagnosticsOpen: false,
  toast: null,

  boot: async () => {
    applyThemePreference(get().themePreference);
    attachTransportListeners(initialTransport, get, set);
    startupHost={saved:lastHost.get("recent")?.node};
    if(typeof window!=="undefined"){
      // A slower host may appear after the local daemon. User input always
      // wins over automatic restoration, including typing in a new draft.
      const clear=()=>{
        startupHost=undefined;
        window.removeEventListener("pointerdown",clear,true);
        window.removeEventListener("keydown",clear,true);
        window.removeEventListener("beforeinput",clear,true);
        window.clearTimeout(timer);
      };
      const timer=window.setTimeout(clear,12000);
      window.addEventListener("pointerdown",clear,true);
      window.addEventListener("keydown",clear,true);
      window.addEventListener("beforeinput",clear,true);
      unsubs.push(clear);
    }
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
    } catch (error) {
      const zh = get().locale === "zh";
      const detail = syncNotice(error instanceof Error ? error.message : undefined, zh);
      get().showToast(detail ?? (zh
        ? "无法恢复连接，请检查设备存储和主机状态后重试。"
        : "Could not restore the connection. Check device storage and host availability."), "error");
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
      void get().selectNode(local.id,get().booting);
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

  toggleRemoteControl: async (enable, address) => {
    if (get().remoteControlBusy) return;
    set({ remoteControlBusy: true });
    try {
      if (!initialTransport.localId && !await get().ensureLocalConnection()) throw new Error("Local engine unavailable");
      const nodeId = initialTransport.localId;
      if (!nodeId) throw new Error("Local engine unavailable");
      if (enable && !address) {
        const dir = await initialTransport.call("device.list",undefined,{nodeId});
        if (dir.managed) {
          get().openSettings("host");
          window.requestAnimationFrame(() => document.querySelector(".pair-host")?.scrollIntoView({block:"nearest"}));
          return;
        }
      }
      const status = await initialTransport.call("engine.setRemote", { enabled: enable, address }, { nodeId });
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
    const origin = profileTransport(get());
    const res = await origin.call("provider.upsertInstance", { instance });
    if (origin !== get().transport) return res;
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

  deleteProviderInstance: async (id, expectedUpdatedAt) => {
    const origin = profileTransport(get());
    await origin.call("provider.deleteInstance", { instanceId: id, expectedUpdatedAt });
    if (origin !== get().transport) return;
    set((s) => ({
      providerInstances: s.providerInstances.filter((i) => i.id !== id),
      providersRevision: s.providersRevision + 1,
    }));
    void get().refreshAgents(false);
  },

  probeDoctor: async (refresh = false) => {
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
 const before=get();
 const {transport,activeNodeId}=before;
 try{
 const res=await transport.call("thread.list",undefined);
 const s=get();
 if(s.transport!==transport || s.activeNodeId!==activeNodeId || !res.desk || res.desk.version<(s.desk?.version??0))return;
 const current=[...s.threads,...s.hiddenThreads];
 const reconciled=reconcileThreads(res.threads,[...before.threads,...before.hiddenThreads],current);
 const {threads,hiddenThreads}=sessionList(reconciled,res.desk);
 const allIDs=new Set(reconciled.map(t=>t.id));
 const events={...s.threadEvents};
 for(const th of current)if(!allIDs.has(th.id)){
 delete events[th.id];lastLoad.delete(th.id);threadDrafts.removeAll(JSON.stringify([activeNodeId,th.id]));
 }
 if(threads.some(t=>!s.worktrees.some(w=>w.id===t.worktreeId)&&s.repos.some(r=>r.id===t.repoId)))return void s.refreshAll();
 const visibleThreads=threads.filter(t=>s.worktrees.some(w=>w.id===t.worktreeId)||isVirtualThread(t));
 const active=afterDeskRefresh(s.activeThreadId,visibleThreads);
 if (s.activeThreadId && !active && activeNodeId && s.activeWorktreeId) {
   lastSelection.set(activeNodeId,{activeWorktreeId:s.activeWorktreeId,activeThreadId:null});
 }
 set({desk:res.desk,hiddenThreads,threads:visibleThreads,activeThreadId:active,threadEvents:events})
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
      const scope = disclosureEpoch;
      void transport.call("device.access", undefined).then(({access,receiptScope}) => {
        if (snapshot === accessEpoch && get().transport === transport)
          set({receiptScope,access: access === "control" ? "control" : "view"});
      }).catch(() => {});
      const local = initialTransport.localId;
      if (local) void initialTransport.call("engine.status", undefined, {nodeId:local})
        .then(status => { if(local === initialTransport.localId && !get().remoteControlBusy && snapshot===accessEpoch)
          set({remoteControlEnabled:status.remote}); }).catch(() => {});
      const before = get();
      const portVersion = portEpoch;
      const [repoRes, wtRes, sessions, permRes, ptyRes, portRes, questionRes] = await Promise.all([
        transport.call("repo.list", undefined),
        transport.call("worktree.list", undefined),
        transport.call("thread.list", undefined),
        transport.call("permission.list", { status: "pending" }).catch(() => null),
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
      if (portVersion !== portEpoch) portRes.forwards = get().portForwards;
      ptyRes.sessions=reconcileTerminals(before.ptySessions,get().ptySessions,ptyRes.sessions);
      const nodes = transport.listNodes();
      const { activeNodeId, activeThreadId, activeWorktreeId: previous } = get();
      if (activeNodeId !== before.activeNodeId) return;
      const visible=sessionList(reconcileThreads(thRes.threads,
        [...before.threads,...before.hiddenThreads], [...get().threads,...get().hiddenThreads]),thRes.desk);
      const {repos,archivedProjects,removedProjects,worktrees,threads}=projectList(activeNodeId,repoRes.repositories,{
        worktrees:wtRes.worktrees,threads:visible.threads,ptySessions:ptyRes.sessions,portForwards:portRes.forwards,
      });
      const saved = activeNodeId && !previous ? lastSelection.get(activeNodeId) : undefined;
      const selected = worktrees.find(w => w.id === (previous ?? saved?.activeWorktreeId));
      const wanted = activeThreadId ?? saved?.activeThreadId;
      const activeThread =
        threads.find(
          (t) =>
            t.id === wanted && !t.sideChatParentId && !isDelegatedThread(t) &&
            (isVirtualThread(t) || !selected || t.worktreeId === selected.id),
        ) ??
        (selected
          ? null
          : (threads.find((t) => t.id !== "rover_main" && !t.sideChatParentId && !isDelegatedThread(t))));
      const activeWorktreeId =
        selected?.id ??
        (activeThread && !isVirtualThread(activeThread)
          ? activeThread.worktreeId
          : undefined) ??
        worktrees[0]?.id ??
        null;
      if (activeNodeId && activeWorktreeId && activeThread?.id !== "rover_main") {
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
        ...changeWorkspace(get(), {
          activeNodeId, activeWorktreeId, activeThreadId:activeThread?.id ?? null,
          worktrees, threads, folderLinks:wtRes.folderLinks ?? [], folderTargets:wtRes.worktrees,
          portForwards:portRes.forwards,
        }, desktopWorkspace()),
        ...(!selected && previous ? {checkpointDiffView:null} : {}),
        worktrees,
        threads,
        activeThreadId: activeThread?.id ?? null,
        activeWorktreeId,
        decisionListsStale: !Array.isArray(permRes?.permissions) || !Array.isArray(questionRes?.questions),
        ...(scope === disclosureEpoch && Array.isArray(permRes?.permissions) ? {permissions: reconcileDecisions(before.permissions,get().permissions,permRes.permissions)} : {}),
        ...(Array.isArray(questionRes?.questions) ? {questions: reconcileDecisions(before.questions,get().questions,questionRes.questions)} : {}),
        ...terminalTabs(get(),ptyRes.sessions,transport),
        portForwards: portRes.forwards,
        activePortId,
      });
      void get().refreshApiProfiles();
      if (activeNodeId === local || !platform.isMobileOS && !local) {
        void get().refreshSshTargets();
      }
      void import("./useV2Store").then(({ useV2Store }) => {
        const v2 = useV2Store.getState();
        void v2.refreshNeedsYou();
        void v2.refreshPolicyRules();
      });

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

  refreshWorktreeGit: async (worktreeId, opts) => {
    const wt =
      get().worktrees.find((w) => w.id === worktreeId) ??
      get().folderTargets.find((w) => w.id === worktreeId);
    if (!wt || !hasGit(wt)) return;

    const existing = gitRefreshInFlight.get(worktreeId);
    if (existing) {
      gitRefreshPending.add(worktreeId);
      if (opts?.forceDiff) gitRefreshForceDiffPending.add(worktreeId);
      return existing;
    }

    const run = (async () => {
      const stateAtStart = get();
      const { transport, diffScope, diffIgnoreWhitespace } = stateAtStart;
      const needDiff =
        Boolean(opts?.forceDiff) ||
        (stateAtStart.inspectorOpen && stateAtStart.inspectorTab === "diff") ||
        (typeof window !== "undefined" &&
          window.innerWidth < 768 &&
          stateAtStart.mobileTab === "diff");
      try {
        const wholeDiff = needDiff && diffScope==="base" && !diffIgnoreWhitespace;
        let status = await transport.call("git.status", {worktreeId,includeCounts:!wholeDiff});
        if (transport!==get().transport) return;
        let diff:WorkspaceDiff|undefined;
        let failure:WorkbenchState["gitFailures"][string];
        if(needDiff){
          try {
            diff=await transport.call("git.diff", {
              worktreeId, staged:diffScope==="staged",baseRef:diffScope==="base"?"HEAD":undefined,
              summaryOnly:status.files.length>48,
              ignoreWhitespace:diffIgnoreWhitespace,
            });
            if (transport!==get().transport) return;
            if(diff.staged && status.indexTree){
              const snapshot=commitSnapshot(status);
              status=await transport.call("git.status",{worktreeId,includeCounts:true});
              if(snapshot && !sameSnapshot(snapshot,commitSnapshot(status))){
                failure="drift";
                diff=undefined;
              }else{
                diff={...diff,stagedSnapshot:snapshot};
              }
            }
          }catch{
            failure="diff";
            diff=undefined;
          }
        }
        set((s) => {
          if (
            s.transport !== transport ||
            !s.worktrees.some((w) => w.id === worktreeId) && !s.folderTargets.some(w=>w.id===worktreeId)
          ) {
            return s;
          }
          const sameScope = s.diffScope===diffScope && s.diffIgnoreWhitespace===diffIgnoreWhitespace;
          const liveBranch=status.detached ? "" : (status.branch || wt.branch);
          const totalAdd = wholeDiff && diff ? diff.totalAdditions : status.files.reduce(
            (acc, f) => acc + (f.additions ?? 0),
            0,
          );
          const totalDel = wholeDiff && diff ? diff.totalDeletions : status.files.reduce(
            (acc, f) => acc + (f.deletions ?? 0),
            0,
          );
          const wtIdx = s.worktrees.findIndex((w) => w.id === worktreeId);
          const curWt = wtIdx >= 0 ? s.worktrees[wtIdx] : undefined;
          const wtChanged =
            curWt !== undefined &&
            (curWt.branch !== liveBranch ||
              curWt.ahead !== status.ahead ||
              curWt.behind !== status.behind ||
              curWt.additions !== totalAdd ||
              curWt.deletions !== totalDel);
          const nextWorktrees = wtChanged
            ? s.worktrees.map((w, i) =>
                i === wtIdx
                  ? {
                      ...w,
                      branch: liveBranch,
                      ahead: status.ahead,
                      behind: status.behind,
                      additions: totalAdd,
                      deletions: totalDel,
                    }
                  : w,
              )
            : s.worktrees;

          const patch: Partial<WorkbenchState> = {
            gitStatus: { ...s.gitStatus, [worktreeId]: status },
            ...(sameScope && (needDiff || s.gitFailures[worktreeId]==="status")
              ? {gitFailures:{...s.gitFailures,[worktreeId]:failure}}:{}),
            ...(wtChanged ? { worktrees: nextWorktrees } : {}),
          };

          if(sameScope && failure){
            patch.gitDiff={...s.gitDiff};
            delete patch.gitDiff[worktreeId];
          }
          if (diff && sameScope) {
            const curSel = s.selectedDiffFile;
            const stillExists =
              curSel && diff.files.some((f) => f.path === curSel);
            patch.gitDiff = { ...s.gitDiff, [worktreeId]: {...diff,ignoreWhitespace:diffIgnoreWhitespace} };
            patch.selectedDiffFile =
              s.activeWorktreeId !== worktreeId || s.checkpointDiffView || stillExists
                ? curSel
                : (diff.files[0]?.path ?? null);
          }

          return patch;
        });
      } catch {
        set(s=>{
          if(s.transport!==transport || ![...s.worktrees,...s.folderTargets].some(w=>w.id===worktreeId)) return s;
          const gitStatus={...s.gitStatus},gitDiff={...s.gitDiff};
          delete gitStatus[worktreeId];
          delete gitDiff[worktreeId];
          return {gitStatus,gitDiff,gitFailures:{...s.gitFailures,[worktreeId]:"status" as const}};
        });
      } finally {
        if (get().transport===transport) gitRefreshInFlight.delete(worktreeId);
        if (get().transport===transport && gitRefreshPending.delete(worktreeId)) {
          const forceNext = gitRefreshForceDiffPending.delete(worktreeId);
          void get().refreshWorktreeGit(
            worktreeId,
            forceNext ? { forceDiff: true } : undefined,
          );
        }
      }
    })();

    gitRefreshInFlight.set(worktreeId, run);
    return run;
  },

  loadThread: async (threadId) => {
    const { transport } = get();
    const before=get();
    const request=++nextLoad;
    const scope=disclosureEpoch;
    const stale=()=>get().transport!==transport || before.activeNodeId!==get().activeNodeId || (lastLoad.get(threadId)??0)>request;
    const res = await transport.call("thread.get", { threadId, allowPartialDecisions:true });
    if(stale())return;
    if(res.thread?.id!==threadId) throw new Error("Unexpected session in host response");
    const events = [...res.events];
    let afterEventId = historyCursor(res, 0, 1000);
    while (afterEventId !== undefined) {
      const page = await transport.call("thread.events", {threadId, afterEventId, limit: 1000});
      if (stale()) return;
      afterEventId = historyCursor(page, afterEventId, 1000);
      events.push(...page.events);
    }
    if(transport!==get().transport)return;
      const isSpecialThread = threadId === "rover_main" || res.thread.roleId?.startsWith("bot:");
      if(!isSpecialThread && !get().threads.some(t=>t.id===threadId))return;
      lastLoad.set(threadId,request);
    const latest=get();
    const live=latest.threads.find(t=>t.id===threadId);
    const fresh=reconcileThread(res.thread,live,before.threads.find(t=>t.id===threadId)!==live);
    if(fresh.status!=="working")useStreamingStore.getState().clearDelta(threadId);
    set((s)=>{
      const updated={...fresh,title:resolveThreadTitle(fresh,s.desk)};
      const checkpoints=(res.checkpoints ?? s.checkpoints[threadId] ?? []).slice();
      if(before.checkpoints[threadId]!==s.checkpoints[threadId]){
        const ids=new Set(checkpoints.map(c=>c.id));
        for(const row of s.checkpoints[threadId]??[])if(!ids.has(row.id))checkpoints.push(row);
      }
      return {
        threads: live ? s.threads.map(t=>t.id===threadId?updated:t) : [...s.threads,updated],
        // A lock/release received during pagination supersedes this snapshot.
        handoffs: res.handoff?.threadId === threadId && before.handoffs[threadId] === s.handoffs[threadId]
          ? { ...s.handoffs, [threadId]: res.handoff } : s.handoffs,
        threadEvents:{...s.threadEvents,[threadId]:mergeHistory(events,s.threadEvents[threadId])},
        checkpoints:{...s.checkpoints,[threadId]:checkpoints},
        ...(res.pendingPermissions===null ? {decisionListsStale:true} : {}),
        permissions:scope===disclosureEpoch && res.pendingPermissions ? reconcileDecisions(before.permissions,s.permissions,res.pendingPermissions,threadId) : s.permissions,
        questions:res.pendingQuestions ? reconcileDecisions(before.questions,s.questions,res.pendingQuestions,threadId) : s.questions,
      };
    });
  },

  setLocale: (locale) => {
    writePreference("prismrover.locale", locale);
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
    writePreference(PREFIX_STORAGE_KEY, clean);
    set({ workbenchPrefix: clean });
  },

  selectNode: async (nodeId, automatic=false) => {
    const current = get();
    if(!current.nodes.some(n=>n.id===nodeId))return;
    if(!automatic)rememberHost(nodeId);
    if(current.activeNodeId===nodeId)return;
    clearFsRefreshState();
    useStreamingStore.getState().clearAll();
    const transport: RoverTransport = bindHost(initialTransport, nodeId, () => get().transport === transport);
    accessEpoch++;
    lastLoad.clear();
    rememberWorkspace(current);
    useDocuments.getState().focus();
    set({ ...emptyHost(), access:nodeId === initialTransport.localId ? "control" : "view", activeNodeId: nodeId, transport });
    await get().refreshAll();
  },

  selectThread: async (threadId) => {
    checkpointViewSeq++;
    const state = get();
    const requested = state.threads.find(t => t.id === threadId);
    if (requested && (isDelegatedThread(requested)||requested.sideChatParentId)) {
      const owner = decisionOwner(requested.id, state.threads);
      if (owner === requested.id) {
        state.showToast(state.locale === "zh" ? "发起会话暂不可用" : "Originating session is unavailable", "error");
        return;
      }
      threadId = owner;
    }
    const t = state.threads.find((x) => x.id === threadId);
    if (!t) return;
    if (threadId === "rover_main") {
      state.setWorkspaceView("rover");
      return;
    }
    if (state.activeThreadId && state.activeThreadId !== threadId) {
      const prev = state.threads.find((x) => x.id === state.activeThreadId);
      if (!prev || prev.status !== "working") {
        useStreamingStore.getState().clearDelta(state.activeThreadId);
      }
    }
    if (t.status !== "working") {
      useStreamingStore.getState().clearDelta(threadId);
    }
    if (!desktopWorkspace()) useDocuments.getState().focus();
    const host=state.activeNodeId;
    if(host){
      rememberHost(host);
      lastSelection.set(host,{activeThreadId:threadId,activeWorktreeId:t.worktreeId});
    }
    set({
      workspaceView: "chat",
      roverOpen: false, projectBeforeRover:undefined,
      ...changeWorkspace(state,{...state,activeThreadId:threadId,activeWorktreeId:t.worktreeId},desktopWorkspace()),
      activeThreadId: threadId,
      activeWorktreeId: t.worktreeId,
      checkpointDiffView: null,
      mobileDrawerOpen: false, mobileTab:"chat",
      onboardingDismissed: true,
    });
    await Promise.all([get().loadThread(threadId), get().refreshWorktreeGit(t.worktreeId)]);
    if (get().transport===state.transport && get().activeThreadId===threadId) void get().refreshAgentCommands();
  },

  selectWorktree: async (worktreeId, overview) => {
    checkpointViewSeq++;
    const w = get().worktrees.find((x) => x.id === worktreeId);
    if (!w) return;
    if (!desktopWorkspace()) useDocuments.getState().focus();
    const match=(x:Thread)=>x.worktreeId===worktreeId && !x.sideChatParentId && !isDelegatedThread(x);
    const t = overview ? undefined : get().threads.find(x=>x.id===get().activeThreadId&&match(x)) ??
      get().threads.find(match);
    const host=get().activeNodeId, transport=get().transport;
    if(host){
      rememberHost(host);
      lastSelection.set(host,{activeThreadId:t?.id ?? null,activeWorktreeId:worktreeId});
    }
    set({
      workspaceView: "chat", roverOpen:false, projectBeforeRover:undefined,
      ...changeWorkspace(get(),{...get(),activeWorktreeId:worktreeId,activeThreadId:t?.id ?? null},desktopWorkspace()),
      activeWorktreeId: worktreeId,
      activeThreadId: t?.id ?? null,
      checkpointDiffView: null,
      mobileDrawerOpen: false, mobileTab:"chat",
      onboardingDismissed: true,
    });
    const selected=()=>get().transport===transport && get().activeNodeId===host &&
      get().activeWorktreeId===worktreeId && !get().roverOpen && get().activeThreadId===t?.id;
    await get().refreshWorktreeGit(worktreeId);
    if (t && selected()) {
      await get().loadThread(t.id);
      if(selected())void get().refreshAgentCommands();
    }
  },

  setSidebarCollapsed: (sidebarCollapsed) => set({ sidebarCollapsed }),
  setAutomationsTab: (automationsTab) => set({ automationsTab }),
  setWorkspaceView: (view, roverTab="chat") => {
    const s = get();
    if (view === "usage") {
      s.openSettings("usage");
      return;
    }
    const target = navigationTarget(view, s.automationsTab);
    if (view === "rover") {
      const rover = s.threads.find(t => t.id === "rover_main");
      set({
        workspaceView:"chat", roverOpen:true, roverTab,
        projectBeforeRover:s.roverOpen ? s.projectBeforeRover : s.activeThreadId,
        activeThreadId:rover?.id ?? s.activeThreadId,
        mobileDrawerOpen:false, mobileTab:"chat", onboardingDismissed:true,
      });
      if (rover) void s.loadThread(rover.id);
      return;
    }
    // The context hub does not own the project selection. Never replace
    // a deleted origin with a different session from the same checkout.
    const prior = s.threads.find(t => t.id === s.projectBeforeRover && t.id !== "rover_main");
    set({
      ...target,
      mobileTab:"chat",
      ...(s.roverOpen ? {activeThreadId:prior?.id ?? null} : {}),
      roverOpen:false, projectBeforeRover:undefined,
      mobileDrawerOpen:false, onboardingDismissed:true,
    });
    if(s.roverOpen && prior)void s.loadThread(prior.id);
  },
  setInspectorOpen: (inspectorOpen) => {
    if (!inspectorOpen) {
      checkpointViewSeq++;
      set({ inspectorOpen: false });
      return;
    }
    const s = get();
    const docsInScope = useDocuments
      .getState()
      .tabs.filter((t) => canRestoreDocument(t,s));
    if (s.openInspectorTabs.length === 0 && docsInScope.length === 0) {
      const hasChanges = s.activeWorktreeId
        ? (s.gitStatus[s.activeWorktreeId]?.files.length ??
            s.gitDiff[s.activeWorktreeId]?.files.length ??
            0) > 0
        : false;
      const fallback: InspectorTab = hasChanges ? "diff" : "files";
      set({
        inspectorOpen: true,
        inspectorTab: fallback,
        openInspectorTabs: [fallback],
      });
      if (fallback === "diff" && s.activeWorktreeId) {
        void get().refreshWorktreeGit(s.activeWorktreeId, { forceDiff: true });
      }
    } else {
      const docs=useDocuments.getState();
      if (!s.openInspectorTabs.length && !docsInScope.some(d=>d.id===docs.active)) docs.focus(docsInScope.at(-1)?.id);
      set({ inspectorOpen: true });
      if (s.inspectorTab === "diff" && s.activeWorktreeId) {
        void get().refreshWorktreeGit(s.activeWorktreeId, { forceDiff: true });
      }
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
    if (!opts?.background) checkpointViewSeq++;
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
    if (tab===get().inspectorTab) checkpointViewSeq++;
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
    const docsInScope = docs.tabs.filter((d) => canRestoreDocument(d,s));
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
    const history=useClosedTabsStore.getState();
    const docs=useDocuments.getState();
    while (history.peekClosed(scope)) {
      const entry = history.popClosed(scope);
      if (!entry) break;
      if (entry.kind === "tool") {
        if (s.openInspectorTabs.some(t=>t===entry.tabId) || !validWorkspaceTool(s,entry.tabId)) continue;
        get().setInspectorTab(entry.tabId as InspectorTab);
      } else {
        const doc = entry.tab;
        if (docs.tabs.some(t=>t.id===doc.id) || !canRestoreDocument(doc,s)) continue;
        docs.open({ ...doc });
        set({ mobileTab: "chat", inspectorOpen: desktopWorkspace() });
      }
      return true;
    }
    return false;
  },
  setLayoutMode: (layoutMode) =>
    set({ layoutMode, inspectorOpen: layoutMode !== "focus" }),
  setInspectorTab: (inspectorTab) => {
    checkpointViewSeq++;
    if (desktopWorkspace()) useDocuments.getState().focus();
    set((s) => ({
      inspectorTab,
      openInspectorTabs: s.openInspectorTabs.includes(inspectorTab)
        ? s.openInspectorTabs
        : [...s.openInspectorTabs, inspectorTab],
      inspectorOpen: true,
    }));
    if (inspectorTab === "diff") {
      const wtId = get().activeWorktreeId;
      if (wtId) void get().refreshWorktreeGit(wtId, { forceDiff: true });
    }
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
  openDelegation: (threadId, label) => {
    const s = get(), scope = scopeOf(s), ownerThreadId = s.activeThreadId;
    if (!ownerThreadId || !threadId || ownerThreadId === threadId) return;
    useDocuments.getState().open({
      id: JSON.stringify(["delegation", scope, ownerThreadId, threadId]), scope, kind: "delegation",
      path: label, threadId, ownerThreadId,
    });
    set({ mobileTab: "chat", inspectorOpen: desktopWorkspace() });
  },
  openPlan:(turn,title,opts)=>{
    const s=get(), scope=scopeOf(s), threadId=s.activeThreadId;
    if(!threadId)return;
    const prevFocus =
      opts?.preserveFocus && typeof document !== "undefined"
        ? (document.activeElement as HTMLElement | null)
        : null;
    useDocuments.getState().open({id:JSON.stringify(["plan",scope,threadId,turn]),scope,kind:"plan",path:title,threadId,turn});
    set({
      ...(opts?.preserveFocus ? {} : { mobileTab: "chat" as const }),
      inspectorOpen: desktopWorkspace(),
    });
    if (prevFocus && typeof requestAnimationFrame !== "undefined") {
      requestAnimationFrame(() => {
        if (document.activeElement !== prevFocus && prevFocus.isConnected) {
          prevFocus.focus({ preventScroll: true });
        }
      });
    }
  },
  openPortPreview:portId=>{
    const s=get(),scope=scopeOf(s),port=s.portForwards.find(p=>p.id===portId);
    if(!port || port.status!=="active" || (port.worktreeId && port.worktreeId!==s.activeWorktreeId))return;
    useDocuments.getState().open({id:JSON.stringify(["port",scope,portId]),scope,kind:"port",path:port.label || ":"+port.localPort,portId});
    set({activePortId:portId,mobileTab:"chat",inspectorOpen:desktopWorkspace()});
  },
  openBrowser:url=>{
    const scope=scopeOf(get());
    const id=JSON.stringify(["browser",scope]);
    const docs=useDocuments.getState();
    const existing=docs.tabs.find(tab=>tab.id===id);
    if(existing) {
      if(url&&url!==existing.url) docs.patch(id,{requestedUrl:url});
      docs.focus(id);
    }else docs.open({id,scope,kind:"browser",path:"",requestedUrl:url});
    set({mobileTab:"chat",inspectorOpen:desktopWorkspace()});
  },
  openLocalFile:file=>{
    useDocuments.getState().open({id:nextTabId(),scope:scopeOf(get()),kind:"file",path:file.name,local:file});
    set({mobileTab:"chat",inspectorOpen:desktopWorkspace()});
  },
  setActivePtyId: (activePtyId) => set({ activePtyId }),
  setActivePortId: (activePortId) => set({ activePortId }),
  setMobileTab: (mobileTab) => {
    set({ mobileTab });
    if (mobileTab === "diff") {
      const wtId = get().activeWorktreeId;
      if (wtId) void get().refreshWorktreeGit(wtId, { forceDiff: true });
    }
  },
  setMobileDrawerOpen: (mobileDrawerOpen) => set({ mobileDrawerOpen }),
  setModal: (name, open) => {
    if (name === "settingsOpen") {
      if (open) get().openSettings();
      else leaveSettings(() => set({settingsOpen: false, settingsIndex: false, archiveReturn: undefined}));
      return;
    }
    set({ [name]: open, ...(name==="newWorktreeOpen" ? { branchIntent: undefined } : {}) } as Partial<WorkbenchState>);
  },
  openSettings: (tab) => leaveSettings(() => {
    if (tab === "schedules") {
      set({settingsOpen: false, automationsTab: "triggers"});
      get().setWorkspaceView("automations");
      return;
    }
    set({
      settingsOpen: true, settingsTab: tab ?? "general",
      settingsIndex: !tab && window.matchMedia("(max-width: 710px)").matches,
      mobileDrawerOpen: false, archiveReturn: undefined,
    });
  }),
  setSettingsTab: (settingsTab) => get().openSettings(settingsTab),
  setDiffScope: (diffScope) => {
    checkpointViewSeq++;
    set({ diffScope, checkpointDiffView: null });
    const wtId = get().activeWorktreeId;
    if (wtId) void get().refreshWorktreeGit(wtId, { forceDiff: true });
  },

  setDiffIgnoreWhitespace: (diffIgnoreWhitespace) => {
    set({diffIgnoreWhitespace});
    const id=get().activeWorktreeId;
    if (id) void get().refreshWorktreeGit(id,{forceDiff:true});
  },

  refreshApiProfiles: async () => {
    try {
      const origin = get().transport;
      if (!get().activeNodeId) return;
      const res = await origin.call("provider.listProfiles", {});
      if (origin === get().transport) {
        set({ apiProfiles: res.profiles ?? [], profileStoreLocked: res.locked === true });
      }
    } catch {
      /* daemon not yet connected */
    }
  },
  upsertApiProfile: async (params) => {
    const origin = profileTransport(get());
    const res = await origin.call("provider.upsertProfile", params);
    if (origin !== get().transport) return;
    set((s) => ({
      apiProfiles: [...s.apiProfiles.filter((p) => p.id !== res.profile.id), res.profile],
    }));
    void get().refreshAgents();
    get().showToast(`Profile "${res.profile.name}" saved`, "success");
  },
  deleteApiProfile: async (id, expectedUpdatedAt) => {
    const origin = profileTransport(get());
    await origin.call("provider.deleteProfile", { id, expectedUpdatedAt });
    if (origin !== get().transport) return;
    set((s) => ({ apiProfiles: s.apiProfiles.filter((p) => p.id !== id) }));
    void get().refreshAgents();
    get().showToast("API Profile deleted", "info");
  },
  testApiProfile: async (id) => {
    return profileTransport(get()).call("provider.testProfile", { id });
  },
  probeApiProfileModels: async (params) => {
    return profileTransport(get()).call("provider.probeProfileModels", params);
  },

  setCoordUrl: (url) => {
    const coordUrl=coordinatorAddress(url);
    if (coordUrl===null) return false;
    try {window.localStorage.setItem("prismrover.coordUrl",coordUrl)}
    catch {
      get().showToast(get().locale==="zh"?"保存连接地址失败":"Could not save this address","error");
      return false;
    }
    set({coordUrl});
    return true;
  },

  refreshSshTargets: async () => {
    if(!product.features.remoteAccess)return;
    try {
      const {transport}=get();
      const res = await transport.call("ssh.listTargets", undefined);
      if (get().transport===transport) set({ sshTargets: res.targets ?? [] });
    } catch {
      /* ignore */
    }
  },
  manageRemoteSsh: async (targetId, action) => {
    const {transport}=get();
    const res = await transport.call("ssh.manageRemote", { targetId, action }, {timeoutMs:120000});
    if(get().transport!==transport) throw new Error("Host changed");
    const zh=get().locale==="zh";
    get().showToast(res.ok ? (zh?"SSH 操作完成":"SSH action complete") : (zh?"SSH 操作失败":"SSH action failed"),res.ok?"success":"error");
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
    const { transport } = get();
    try {
      const res = await transport.call("thread.rename", {
        threadId,
        title,
        manual: true,
        commandId: `ren_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      });
      const updated = res.thread;
      set((s) => ({
        threads: s.threads.map((t) =>
          t.id === threadId
            ? {
                ...t,
                title: updated.title,
                titleLocked: updated.titleLocked ?? true,
                stateVersion: updated.stateVersion ?? t.stateVersion,
                updatedAt: updated.updatedAt,
              }
            : t,
        ),
        hiddenThreads: s.hiddenThreads.map((t) =>
          t.id === threadId
            ? {
                ...t,
                title: updated.title,
                titleLocked: updated.titleLocked ?? true,
                stateVersion: updated.stateVersion ?? t.stateVersion,
                updatedAt: updated.updatedAt,
              }
            : t,
        ),
      }));
      void get().refreshDesk();
      return true;
    } catch (err) {
      get().showToast(err instanceof Error ? err.message : String(err), "error");
      return false;
    }
  },

  sendPrompt: async (text, mode, attachments, grillMe, submission, retry) => {
    const { transport, activeThreadId, activeNodeId } = get();
    const trimmed = text.trim();
    if (!activeThreadId || !trimmed) return false;
    const scopeKey = JSON.stringify(["prompt", activeNodeId, activeThreadId]);
    const recipient=get().threads.find(t=>t.id===activeThreadId);
    if(!recipient||get().access!=="control")return false;
    const expectedReceiver=receiverOf(recipient);
    const intentPayload = { expectedReceiver, threadId: activeThreadId, text: trimmed, mode, attachments: attachments ?? [], grillMe: !!grillMe };
    const id = submissionId(submission);
    const requestId = id ? "send_"+id : commandIntents.begin(scopeKey, "send", intentPayload);
    try {
      if (submission?.receiptScope && submission.receiptScope !== get().receiptScope)
        throw new Error(get().locale==="zh"?"请使用原配对核对发送结果。":"Check delivery using the original pairing.");
      if (id && retry && activeNodeId) {
        const status = await transport.call("command.lookup", {commandId:requestId});
        if(promptReceipt(id,{nodeId:activeNodeId,worktreeId:recipient.worktreeId,threadId:activeThreadId},status)){
          sentExcerpts(attachments);
          return true;
        }
        if(submission?.receiver!==JSON.stringify(expectedReceiver))
          throw new Error(get().locale==="zh"?"接收者已变化，请核对后重新编辑草稿。":"Recipient changed. Review and edit the draft before sending.");
      }
      const wireAttachments = attachments && hasDeviceExcerpt(attachments)
        ? await loadDeviceExcerpts(initialTransport,activeNodeId,attachments) : attachments;
      if (get().transport !== transport || get().activeThreadId !== activeThreadId || get().access !== "control") return false;
      const { accepted } = await transport.call("thread.prompt", { requestId,expectedReceiptScope:submission?.receiptScope,expectedReceiver, threadId: activeThreadId, text: trimmed, mode, attachments:wireAttachments, grillMe, context:capture(recipient.worktreeId,activeThreadId,attachments) }, agentStartOptions);
      if (accepted) {
        sentExcerpts(attachments);
        commandIntents.acknowledge(scopeKey, requestId);
      }
      return accepted;
    } catch (err) {
      commandIntents.fail(scopeKey, requestId, err);
      if (submission?.receiptScope && activeNodeId && transport.getState().phase==="open" &&
          get().transport===transport && get().activeNodeId===activeNodeId && get().receiptScope===submission.receiptScope &&
          (err as {data?:{code?:string}})?.data?.code==="command_conflict") {
        const status=await transport.call("command.lookup",{commandId:requestId}).catch(()=>null);
        if(status && withdrawalRecorded(requestId,{nodeId:activeNodeId,worktreeId:recipient.worktreeId,threadId:activeThreadId},status))return false;
      }
      if (get().transport === transport && get().activeThreadId === activeThreadId) get().showToast(err instanceof Error ? err.message : String(err), "error");
      return false;
    }
  },

  grillDraft:null,

  answerQuestion: async (questionId, answers, cancelled = false) => {
    const before = get();
    const { transport } = before;
    const scope=disclosureEpoch;
    let submission:ReturnType<typeof decisionSubmission>|undefined;
    try {
      submission = decisionSubmission(before,before.questions.find(q=>q.id===questionId));
      const res = await transport.call("question.answer", { ...submission, questionId, answers, cancelled }, agentStartOptions);
      if(scope!==disclosureEpoch || before.activeNodeId!==get().activeNodeId || transport!==get().transport || !res.question?.id || res.question.id!==questionId) return;
      if (before.activeNodeId) useAttention.getState().settled?.(before.activeNodeId, "question", res.question);
      set((s) => ({
        threads: applyDecisionCommit(s.threads,res.question.threadId,res.commit),
        questions: applyDecision(s.questions,res.question),
      }));
    } catch (err) {
      await reconcileDecisionReply(get, set, before, scope, submission, "question", questionId, err);
      return;
    }
    await reconcileDecisionReply(get, set, before, scope, submission, "question", questionId);
  },

  refreshAgentCommands: async () => {
    const request = ++agentCommandSeq;
    const { transport, threads, activeThreadId, activeNodeId } = get();
    const thread = threads.find(t => t.id === activeThreadId);
    if (!thread || transport.getState().phase !== "open") {
      set({ agentCommands: [], agentCommandScope: undefined });
      return;
    }
    const scope = commandScope(activeNodeId, thread);
    let items: AgentCommandItem[] = [];
    try {
      const res = await transport.call("agent.listCommands", {
        threadId:thread.id, worktreeId:thread.worktreeId, provider:thread.provider,
      });
      items = res.commands ?? [];
    } catch {
      // A missing or unavailable catalogue must not preserve stale actions.
    }
    const current = get();
    const target = current.threads.find(t => t.id === current.activeThreadId);
    if (request === agentCommandSeq && current.transport === transport && target &&
        commandScope(current.activeNodeId, target) === scope) {
      set({agentCommands: items, agentCommandScope: scope});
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

  cancelTurn: async (threadId) => {
    const { transport } = get();
    const activeThreadId = threadId ?? get().activeThreadId;
    if (!activeThreadId) return;
    useStreamingStore.getState().clearDelta(activeThreadId);
    const active = get().threads.find(t=>t.id===activeThreadId);
    await transport.call("thread.cancel", { threadId: activeThreadId, expectedTurn: active?.turnCount });
    if (get().transport === transport && get().activeThreadId === activeThreadId) await get().loadThread(activeThreadId);
  },

  resolvePermission: async (permissionId, decision, reason) => {
    const before = get();
    const { transport } = before;
    const scope=disclosureEpoch;
    let submission:ReturnType<typeof decisionSubmission>|undefined;
    try {
      submission = decisionSubmission(before,before.permissions.find(p=>p.id===permissionId));
      const { permission,commit } = await transport.call("permission.resolve", { ...submission, permissionId, decision, reason });
      if (scope!==disclosureEpoch || before.activeNodeId!==get().activeNodeId || get().transport !== transport || permission?.id !== permissionId) return;
      if (before.activeNodeId) useAttention.getState().settled?.(before.activeNodeId, "permission", permission);
      set(s => ({
        threads: applyDecisionCommit(s.threads,permission.threadId,commit),
        permissions: s.permissions.map(p => p.id === permissionId && p.threadId === permission.threadId && p.status === "pending" ? permission : p),
      }));
    } catch (err) {
      await reconcileDecisionReply(get, set, before, scope, submission, "permission", permissionId, err);
      return;
    }
    await reconcileDecisionReply(get, set, before, scope, submission, "permission", permissionId);
  },

  handoffToTerminal: async (threadId) => {
    const { transport, activeNodeId } = get();
    const current = () => get().transport === transport && get().activeNodeId === activeNodeId;

    try {
      const thread = get().threads.find(t => t.id === threadId);
      if (!thread || get().activeThreadId !== threadId || get().access !== "control") return;
      const res = await transport.call("thread.handoffToTerminal", {
        threadId, expectedProvider: thread.provider, expectedTurn: thread.turnCount,
      }, agentStartOptions);
      if (!current() || get().activeThreadId !== threadId) return;
      res.session=terminalStatus(transport,activeNodeId,res.session);
      if(res.session.status==="exited" && res.session.exitCode===0)return;
      if(res.session.status==="running")markNewTerminal(transport,res.session.id);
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
      if (!current()) return;
      const message = err instanceof Error ? err.message : String(err);
      get().showToast(get().locale === "zh" && message.includes("native session unavailable")
        ? "此会话没有可接续的原生记录。请继续聊天，或从总览新建终端。"
        : message, "error");
    }
  },

  setThreadPolicy: async (threadId, policy) => {
    const { transport, activeNodeId, threads } = get();
    const current = () => get().transport === transport && get().activeNodeId === activeNodeId;
    const before = threads.find(t => t.id === threadId);
    try {
      const res = await transport.call("thread.setPolicy", { threadId, policy });
      if (!current() || res.thread.id !== threadId) return;
      set((s) => ({
        threads: mergeThreadReply(s, res.thread, before),
        policyRestartBanner: res.restartRecommended
          ? { threadId, reason: res.restartReason || "Restart CLI session to apply new sandbox flags." }
          : s.policyRestartBanner?.threadId === threadId
            ? null
            : s.policyRestartBanner,
      }));
    } catch (err) {
      if (!current()) return;
      const message = err instanceof Error ? err.message : String(err);
      const zh = get().locale === "zh";
      get().showToast(
        message.includes("Finish or stop active delegated agents")
          ? zh ? "请等待子 Agent 完成或先停止委派，再更改权限。" : "Finish or stop active delegated agents before changing access."
          : message.includes("finish or explicitly stop the current task")
            ? zh ? "请等待任务完成或先停止当前任务，再更改权限。" : "Finish or stop the current task before changing access."
            : message,
        "error",
      );
    }
  },

  restartThreadRuntime: async (threadId) => {
    const { transport, activeNodeId, threads } = get();
    const current = () => get().transport === transport && get().activeNodeId === activeNodeId;
    const before = threads.find(t => t.id === threadId);
    try {
      const res = await transport.call("thread.restart", { threadId, preserveSummary: true }, agentStartOptions);
      if (!current() || res.thread.id !== threadId) return;
      set((s) => ({
        threads: mergeThreadReply(s, res.thread, before),
        policyRestartBanner: s.policyRestartBanner?.threadId === threadId ? null : s.policyRestartBanner,
      }));
      get().showToast(
        get().locale === "zh" ? "已使用新访问模式重启并续接上下文" : "Restarted runtime with updated access mode",
        "success",
      );
    } catch (err) {
      if (!current()) return;
      get().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  dismissPolicyRestart: () => set({ policyRestartBanner: null }),

  handoffThread: async (threadId, toProvider, toModel, instructions, toProfileId, toReasoningEffort, toRoleId, toInstanceId) => {
    const { transport, activeNodeId, threads } = get();
    const current = () => get().transport === transport && get().activeNodeId === activeNodeId;
    const before = threads.find(t => t.id === threadId);
    try {
      const res = await transport.call("thread.handoff", { threadId, toProvider, toModel, instructions, toProfileId, toReasoningEffort, toRoleId, toInstanceId }, agentStartOptions);
      if (!current() || res.thread.id !== threadId) return false;
      set((s) => ({
        threads: mergeThreadReply(s, res.thread, before),
        handoffOpen: s.activeThreadId === threadId ? false : s.handoffOpen,
      }));
      const latest = get().threads.find(t => t.id === threadId);
      if (latest && latest.provider === res.thread.provider && latest.model === res.thread.model &&
          latest.instanceId === res.thread.instanceId && latest.profileId === res.thread.profileId &&
          latest.reasoningEffort === res.thread.reasoningEffort)
        remember(activeNodeId, get().worktrees.find(w => w.id === latest.worktreeId)?.repoId,
          latest.provider, latest.model, latest.profileId, latest.reasoningEffort);
      if (get().activeThreadId !== threadId) return true;
      void get().refreshAgentCommands();
      get().showToast(`${get().locale==="zh"?"已切换至":"Switched to"} ${(product.roles as {id:string;name:string}[]).find(r=>r.id===toRoleId)?.name||res.thread.model||toProvider}`, "success");
      return true;
    } catch (err) {
      if (!current()) return false;
      get().showToast(err instanceof Error ? err.message : String(err), "error");
      return false;
    }
  },

  viewCheckpointDiff: async (checkpoint,path) => {
    const { transport } = get();
    const request = ++checkpointViewSeq;
    const current = () => request===checkpointViewSeq && transport===get().transport
      && checkpoint.threadId===get().activeThreadId && checkpoint.worktreeId===get().activeWorktreeId;
    if (!current()) return;
    try {
      const diff = await transport.call("checkpoint.diff", { checkpointId: checkpoint.id });
      if (!current()) return;
      get().setInspectorTab("diff");
      set({
        checkpointDiffView: { checkpointId: checkpoint.id, turn: checkpoint.turn, summary: checkpoint.summary, diff },

        selectedDiffFile: diff.files.find(f=>f.path===path)?.path ?? diff.files[0]?.path ?? null,
        mobileTab: "diff",
      });
    } catch (err) {
      if (current()) get().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  clearCheckpointDiff: () => {
    checkpointViewSeq++;
    const wtId = get().activeWorktreeId;
    const live = wtId ? get().gitDiff[wtId] : undefined;
    set({ checkpointDiffView: null, selectedDiffFile: live?.files[0]?.path ?? null });
  },

  rollbackCheckpoint: async (threadId, checkpointId, expectedRevision, opts) => {
    const { transport, activeWorktreeId } = get();
    const current = () => transport===get().transport && get().activeThreadId===threadId && get().activeWorktreeId===activeWorktreeId;
    if(!current() || get().access!=="control") return;
    const revision = ++checkpointViewSeq;
    try {
      const res = await transport.call("checkpoint.rollback", {
        threadId,
        checkpointId,
        expectedRevision,
        truncateConversation: Boolean(opts?.truncateConversation),
      });
      if (transport!==get().transport) return;
      if (!current() || revision!==checkpointViewSeq) {
        await get().refreshAll();
        return;
      }
      set({ checkpointDiffView: null });
      if (res.restoredThread) {
        set(s=>({threads:[res.restoredThread!, ...s.threads.filter(t=>t.id!==res.restoredThread!.id)]}));
        await get().selectThread(res.restoredThread.id);
      } else await get().loadThread(threadId);
      if (transport!==get().transport) return;
      await get().refreshWorktreeGit(res.checkpoint.worktreeId);
      if (transport!==get().transport) return;
      const before = get().permissions;
      const scope=disclosureEpoch;
      const permRes = await transport.call("permission.list", { status: "pending" });
      if (transport!==get().transport) return;
      if(scope===disclosureEpoch) set(s=>({ permissions: reconcileDecisions(before,s.permissions,permRes.permissions) }));
      const zh = get().locale === "zh";
      const backupSuffix = res.backupRef ? ` · ${res.backupRef}` : "";
      get().showToast(
        res.restoredThread
          ? zh
            ? `已恢复到第 ${res.restoredTurn} 轮并创建副本会话${backupSuffix}`
            : `Restored turn ${res.restoredTurn} and forked session${backupSuffix}`
          : zh
            ? `已原地恢复到第 ${res.restoredTurn} 轮（保留原会话与暂存区）${backupSuffix}`
            : `Restored files in-place to turn ${res.restoredTurn} (kept session & index)${backupSuffix}`,
        "success",
      );
    } catch (err) {
      if (transport===get().transport) get().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  stageFiles: async (worktreeId, opts) => {
    const { transport } = get();
    try {
      if (get().access !== "control") return;
      const result = opts.unstage
        ? await transport.call("git.unstage", { worktreeId, paths: opts.paths, all: opts.all })
        : await transport.call("git.stage", { worktreeId, paths: opts.paths, all: opts.all });
      if (get().transport === transport && result.ok) await get().refreshWorktreeGit(worktreeId,{forceDiff:true});
    } catch (err) {
      if (get().transport === transport) get().showToast(err instanceof Error ? err.message : String(err), "error");
    }
  },

  draftCommitMessage: async worktreeId => get().transport.call("git.draftCommit", { worktreeId }),

  commitChanges: async (worktreeId, message, reviewed, pushAfter = false) => {
    const { transport, activeNodeId } = get();
    const reviewedSnapshot=commitSnapshot(reviewed);
    if (get().access!=="control" || reviewed.worktreeId!==worktreeId || !reviewedSnapshot) return false;
    const key=JSON.stringify([activeNodeId,worktreeId]);
    const operationId=crypto.randomUUID();
    try {
      const expected=reviewIdentity(reviewedSnapshot);
      const c = await transport.call("git.commit", {worktreeId,message,expected,operationId},{timeoutMs:330000})
        .catch(async error=>{
          if(transport!==get().transport)throw error;
          const op=await transport.call("git.operation",{operationId}).catch(()=>undefined);
          if(op?.state==="done" && op.result?.commitSha) return {commitSha:op.result.commitSha};
          throw error;
        });
      if (!c.commitSha) throw new Error(get().locale==="zh"?"未确认提交结果，请核对分支":"Commit result unconfirmed. Check the branch.");
      if (get().transport!==transport) return true;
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
    if(!pending || get().access!=="control") return;
    const operationId=crypto.randomUUID();
    try {
      const result=await transport.call("git.push",{worktreeId,...pending,operationId},{timeoutMs:330000})
        .catch(async error=>{
          if(transport!==get().transport)throw error;
          const op=await transport.call("git.operation",{operationId}).catch(()=>undefined);
          if(op?.state==="done" && op.result?.pushed)return {pushed:true,output:""};
          throw error;
        });
      if(!result.pushed) throw new Error(result.output || "Check remote status");
      set(s=>{
        const next={...s.pendingPush};
        if(next[key]===pending) delete next[key];
        return {pendingPush:next};
      });
      if (transport!==get().transport) return;
      get().showToast(pending.commitSha.slice(0,7)+" · Push ✓","success");
      void get().refreshWorktreeGit(worktreeId);
    } catch(err) {
      if(transport===get().transport) get().showToast("Commit ✓ · Push "+String(err),"error");
    }
  },

  addNode: async (req) => {
    if (req.kind === "ssh") {
      if (platform.isMobileOS || !(await get().ensureLocalConnection())) {
        throw new Error("Configure SSH on the desktop host");
      }
      const { transport, activeNodeId, activeWorktreeId } = get();
      const connection = await transport.call("ssh.connect", {
        target: {
          name: req.name, host: req.host || req.name, hostname: req.hostname || req.host || req.name,
          user: req.user || "", port: req.port ?? 22, identityFile: req.identityFile, proxyJump: req.proxyJump,
          controlMaster: true, autoBootstrap: false,
        },
        expectedHostKeySha256: req.expectedHostKeySha256,
      }, { timeoutMs: 40000 });
      const current = get();
      if (current.transport !== transport || current.activeNodeId !== activeNodeId ||
          current.activeWorktreeId !== activeWorktreeId) throw new Error("SSH workspace changed");
      if (!connection.connected) throw new Error("SSH_CONFIRM:" + connection.verifyHostKey);
      await current.createPty({ ssh: {targetId:connection.target.id, connectionId:connection.connectionId} });
      if (get().transport === transport) void get().refreshSshTargets();
      return [connection.target.name + " · SSH ✓"];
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

  createWorktree: async ({ repoId, branch, baseBranch, targetId, runSetupCommands, trustSetup, issueSource }) => {
    const { transport, access } = get();
    if (access === "view") return;
    const { worktree, setupLogs, setupTrustRequired, issueLinked } = await transport.call("worktree.create", {
      issueSource,
      repoId,
      branch,
      baseBranch,
      targetId,
      runSetupCommands: get().canManageAgents && runSetupCommands === true,
      trustSetup: get().canManageAgents && trustSetup === true,
    });
    if (get().transport !== transport) return;
    try {
      await get().refreshAll();
      if (get().transport !== transport) return;
      await get().selectWorktree(worktree.id, true);
    } finally {
      if (get().transport === transport && !setupTrustRequired) {
        set({ newWorktreeOpen: false, branchIntent: undefined });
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
    if (issueSource && issueLinked !== true) {
      get().showToast(zh ? "工作树已创建，工单未关联。可以手动分组。" :
        "Worktree created without an issue link. You can group its sessions manually.", "info");
      return {worktreeId:worktree.id};
    }
    const failed = setupLogs?.some(line => line.startsWith("[setup failed]"));
    get().showToast(failed
      ? (zh ? "工作树已创建，初始化脚本失败" : "Worktree created, setup failed")
      : (zh ? "已创建工作树 " : "Worktree created ") + branch, failed ? "error" : "success");
    return { worktreeId: worktree.id };
  },

  trustRepoSetup: async ({ repoId, sha256, worktreeId }) => {
    const { transport, access, locale } = get();
    if (access === "view" || !get().canManageAgents) return;
    const res = await transport.call("repo.trustSetup", { repoId, sha256, worktreeId });
    if (get().transport !== transport) return;
    const zh = locale === "zh";
    const failed = res.setupLogs?.some(line => line.startsWith("[setup failed]"));
    set({ newWorktreeOpen: false, branchIntent: undefined });
    get().showToast(
      failed
        ? (zh ? "已信任配置，但初始化脚本执行失败" : "Setup trusted, but a command failed")
        : (zh ? "已信任 prover.yaml 并完成初始化" : "Trusted prover.yaml and completed setup"),
      failed ? "error" : "success",
    );
  },

  forkThread: async (threadId, messageId, opts) => {
    const {transport,access,locale,activeNodeId} = get();
    const current=()=>get().transport===transport&&get().activeNodeId===activeNodeId;
    if(access!=="control"||!activeNodeId)return null;
    try {
      const {thread}=await transport.call("thread.fork",{threadId,messageId,sideChat:opts?.sideChat,title:opts?.title});
      if(!current())return null;
      await get().refreshAll();
      if(!current())return null;
      if (!opts?.sideChat) {
        if(get().activeThreadId!==threadId)return thread;
        await get().selectThread(thread.id);
        if (current() && get().activeThreadId===thread.id) get().showToast(locale==="zh"?"已创建会话分支，工作区文件保持不变":"Branched chat. Workspace files unchanged.","success");
      }
      return thread;
    } catch(err) {
      if(current())get().showToast(err instanceof Error ? err.message : String(err),"error");
      return null;
    }
  },
  createThread: async (worktreeId, provider, model, profileId, first, reasoningEffort, instanceId) => {
    const { transport, access, activeNodeId } = get();
    if (access === "view") return;
    if (!provider) {
      await get().selectWorktree(worktreeId, true);
      void get().refreshAgents();
      return;
    }
    const current=()=>get().transport===transport && get().activeNodeId===activeNodeId;
    const createScope = JSON.stringify(["create", activeNodeId, worktreeId]);
    const createPayload = { worktreeId, provider, model: model ?? "", profileId: profileId ?? "", instanceId: instanceId ?? "", reasoningEffort: reasoningEffort ?? "", roleId: first?.roleId ?? "", policy: first?.policy ?? "auto" };
    const id = submissionId(first?.submission);
    const commandId = id ? "thr_"+id : commandIntents.begin(createScope, "thr", createPayload);
    let created=false;
    try {
      if (id && first?.retry && activeNodeId) {
        const lookup = await transport.call("command.lookup", {commandId:"send_"+id});
        const original=promptReceipt(id,{nodeId:activeNodeId,worktreeId},lookup);
        if(original) {
          sentExcerpts(first.attachments);
          if(current())await get().refreshAll();
          if(!first.background && current() && get().activeWorktreeId===worktreeId && !get().activeThreadId)
            await get().selectThread(original);
          return true;
        }
      }
      // Test both hosts before creating a session. Re-read after creation as
      // the source device's grant may change while waiting for the receipt.
      if (first?.attachments && hasDeviceExcerpt(first.attachments))
        await loadDeviceExcerpts(initialTransport,activeNodeId,first.attachments);
      if(!current() || get().access!=="control")return;
      const frozen=first?capture(worktreeId,undefined,first.attachments):undefined;
      // Leave `title` empty so backend keeps `title_locked = false` on turn 0,
      // allowing AutoTitle cleanup and turn-1 utility-model summarization to run.
      const res = await transport.call("thread.create", { commandId, worktreeId, provider, model, profileId, instanceId, reasoningEffort, roleId:first?.roleId, policy: first?.policy ?? "auto", title: "" });
      created=true;
      if (!current() || get().access!=="control") return;
      remember(activeNodeId,get().worktrees.find(w=>w.id===worktreeId)?.repoId,provider,model,profileId,reasoningEffort);
      if(first){
        const expectedReceiver=receiverOf(res.thread);
        const firstRequestId=id ? "send_"+id : "send_"+commandId;
        const wireAttachments=first.attachments && hasDeviceExcerpt(first.attachments)
          ? await loadDeviceExcerpts(initialTransport,activeNodeId,first.attachments) : first.attachments;
        if (!current() || get().access!=="control") return;
        const {accepted}=await transport.call("thread.prompt",{requestId:firstRequestId,expectedReceiver,threadId:res.thread.id,text:first.text.trim(),mode:first.mode,attachments:wireAttachments,grillMe:first.grillMe,context:frozen && {...frozen,threadId:res.thread.id}}, agentStartOptions);
        if(!accepted) throw new Error(get().locale==="zh"?"未发送，请重试":"Message not sent. Try again.");
        sentExcerpts(first.attachments);
      }
      commandIntents.acknowledge(createScope, commandId);
      if(current())await get().refreshAll().catch(()=>{});
      if (!first?.background && current() && (!first || (get().activeWorktreeId === worktreeId && !get().activeThreadId))) await get().selectThread(res.thread.id).catch(()=>{});
      return true;
    } catch (err) {
      if(!created)commandIntents.fail(createScope, commandId, err);
      if(current()){
        const detail=err instanceof Error ? err.message : String(err);
        const hint=created && first ? (get().locale==="zh"?"已创建会话。重试时会先核对首条消息。":"Session created. Retry checks the first message before sending.")+" " : "";
        get().showToast(hint+detail, "error");
        if(created)void get().refreshAll();
      }
    }
  },

  createPty: async (opts) => {
    const { transport, activeWorktreeId, activeNodeId } = get();
    const worktreeId = opts?.worktreeId ?? activeWorktreeId ?? undefined;
    const res = opts?.ssh
      ? await transport.call("ssh.openPty", { ...opts.ssh, worktreeId })
      : await transport.call("pty.create", { worktreeId, title: opts?.title });
    if (get().transport !== transport || get().activeNodeId !== activeNodeId) return res.session;
    res.session=terminalStatus(transport,activeNodeId,res.session);
    if(res.session.status==="exited" && res.session.exitCode===0)return res.session;
    const focus=get().activeWorktreeId === activeWorktreeId;
    if (focus && res.session.status==="running") markNewTerminal(transport,res.session.id);
    if(focus && !opts?.keepSelection) {
      if (typeof window !== "undefined" && window.innerWidth < 768) {
        get().setMobileTab("pty");
      } else {
        get().setInspectorTab("pty");
      }
    }
    set(s=>terminalTabs(
      focus && !opts?.keepSelection ? {...s,activePtyId:res.session.id} : s,
      [...s.ptySessions.filter(p=>p.id!==res.session.id),res.session],transport
    ));
    return res.session;
  },

  closePtyTab: (sessionId) => {
    const s=get();
    const current=s.ptySessions.find(p=>p.id===sessionId);
    if(!current)return;
    const hidden=current.status==="running";
    if(!hidden)forgetTerminal(s.transport,sessionId,s.activeNodeId);
    preference(s.activeNodeId,sessionId,hidden?"hidden":undefined);
    set(latest=>terminalTabs(latest,latest.ptySessions,latest.transport));
  },

  refreshPorts: async () => {
    const {transport,activeNodeId}=get();
    const request=++portEpoch;
    if (!activeNodeId || !product.features.remoteAccess) return;
    try {
      const {forwards}=await transport.call("port.list",undefined);
      if(request!==portEpoch || get().transport!==transport || activeNodeId!==get().activeNodeId)return;
      set(s=>({
        portForwards:forwards,
        activePortId:forwards.some(f=>f.id===s.activePortId)?s.activePortId:null,
      }));
    } catch {
      if(request===portEpoch && get().transport===transport) set({portForwards:[],activePortId:null});
    }
  },
  forwardPort: async (opts) => {
    const { transport } = get();
    const scope=scopeOf(get());
    const res = await transport.call("port.forward", opts);
    if(get().transport!==transport || scopeOf(get())!==scope)return;
    ++portEpoch;
    set(s=>({
      portForwards:[...s.portForwards.filter(p=>p.id!==res.forward.id), res.forward],
      activePortId:res.forward.id,
    }));
    get().openPortPreview(res.forward.id);
    void get().refreshPorts();
  },

  closePort: async (id) => {
    const { transport } = get();
    const scope=scopeOf(get());
    await transport.call("port.unforward", { id });
    if(get().transport!==transport || scope!==scopeOf(get()))return;
    ++portEpoch;
    const docs=useDocuments.getState();
    for (const tab of docs.tabs) if(tab.kind==="port" && tab.portId===id && tab.scope===scopeOf(get()))docs.close(tab.id);
    set((s) => {
      const next = s.portForwards.filter((p) => p.id !== id);
      const neighbor=next.find(p=>p.status!=="closed"&&(!p.worktreeId||p.worktreeId===s.activeWorktreeId));
      return {
        portForwards: next,
        activePortId: s.activePortId === id ? (neighbor?.id ?? null) : s.activePortId,
      };
    });
    void get().refreshPorts();
  },
}));

export function useT() {
  const locale = useWorkbenchStore((s) => s.locale);
  return (key: I18nKey) => translate(locale, key);
}
