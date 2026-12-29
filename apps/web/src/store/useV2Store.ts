import { settingsPage } from "./navigation.logic";
import { create } from "zustand";
import {connectedHost, selectedQuotaScope, rememberQuota, pruneQuotas, type QuotaHistory} from "./hostStatus.logic";
import type {
  AgentProvider,
  AutomationTrigger,
  BotConfig,
  ContextCompactionRecord,
  ContextHubSnapshot,
  DagTree,
  DesignPickResult,
  DiscoveredPort,
  GlobalMemoryEntry,
  GlobalMemoryWrite,
  NeedsYouItem,
  OrchestratorTask,
  PolicyRules,
  RacingSession,
  RateLimitGuardStatus,
  RepoMemoryEntry,
  RoverOverview,
  Thread,
  UsageEntry,
  UsageSummary,
  VerificationReport,
} from "@prism-rover/protocol";
import { useWorkbenchStore } from "./useWorkbenchStore";

import {mobileQueue,type MobileQueue} from "./offlineQueue";
export type {OfflineQueueItem} from "./offlineQueue";
let usageRefreshTimer: ReturnType<typeof setTimeout> | null = null;

interface V2State extends MobileQueue {
  needsYou: NeedsYouItem[];
  needsYouStale: boolean;
  orchestratorTasks: OrchestratorTask[];
  usageSummary: UsageSummary | null;
  usageHost:string|null;
  usageRevision: number;
  lastUsageEntry: UsageEntry | null;
  rateLimitStatus: RateLimitGuardStatus | null;
  rateLimitHost: string | null;
  quotaHistory: QuotaHistory;
  policyRules: PolicyRules | null;
  verificationReports: Record<string, VerificationReport>;
  racingSessions: RacingSession[];
  activeRacingId: string | null;
  dagTree: DagTree | null;
  dagScope: string;
  dagFailed: boolean;
  repoMemories: RepoMemoryEntry[];
  automationTriggers: AutomationTrigger[];
  bots: BotConfig[];
  roverOverview: RoverOverview | null;
  contextHub: ContextHubSnapshot | null;
  contextHubFailed: boolean;
  discoveredPorts: DiscoveredPort[];
  lastDesignPick: DesignPickResult | null;
  beforeSnapshotBase64: string | null;
  afterSnapshotBase64: string | null;

  loading: Record<string, boolean>;

  // Event-driven updates from transport push notifications
  applyNeedsYou: (items: NeedsYouItem[],stale?:boolean) => void;
  applyVerificationReport: (report: VerificationReport) => void;
  applyRacingSession: (session: RacingSession) => void;
  applyDiscoveredPorts: (ports: DiscoveredPort[]) => void;
  applyUsageUpdated: (entry: UsageEntry) => void;
  applyRateLimitStatus: (status: RateLimitGuardStatus) => void;

  // RPC actions
  refreshRateLimitStatus: () => Promise<void>;
  refreshNeedsYou: () => Promise<void>;
  refreshOrchestratorTasks: (roleId?: string,repoId?:string) => Promise<void>;
  upsertOrchestratorTask: (task: OrchestratorTask) => Promise<boolean>;
  compactThread: (threadId: string, reason?: string) => Promise<ContextCompactionRecord | null>;
  refreshUsageSummary: (repoId?: string) => Promise<void>;
  refreshPolicyRules: () => Promise<void>;
  savePolicyRules: (rules: PolicyRules) => Promise<boolean>;
  runVerification: (worktreeId: string, threadId: string | undefined, ticket: string) => Promise<VerificationReport | null>;
  refreshRacingSessions: () => Promise<void>;
  startRacing: (opts: import("@prism-rover/protocol").RpcParams<"racing.start">) => Promise<RacingSession | null>;
  judgeRacing: (sessionId: string) => Promise<RacingSession | null>;
  adoptRacing: (sessionId: string, winnerThreadId: string, cleanupLosers?: boolean) => Promise<void>;
  setActiveRacingId: (id: string | null) => void;
  refreshDagTree: (repoId?: string) => Promise<void>;
  refreshRepoMemories: (repoId: string) => Promise<void>;
  upsertRepoMemory: (memory: RepoMemoryEntry) => Promise<boolean>;
  deleteRepoMemory: (memory: RepoMemoryEntry) => Promise<boolean>;
  refreshAutomationTriggers: () => Promise<void>;
  upsertAutomationTrigger: (trigger: AutomationTrigger, onError?: (reason:string)=>void, confirmTarget?: boolean, confirmBudgetRemoval?: boolean) => Promise<boolean>;
  pauseAutomationTrigger: (trigger: AutomationTrigger) => Promise<boolean>;
  deleteAutomationTrigger: (trigger: AutomationTrigger) => Promise<boolean>;
  wakeHost: (mac: string, broadcastAddr?: string, hostToProbe?: string, port?: number) => Promise<boolean>;
  exportAuditBundle: (threadId: string, worktreeId?: string) => Promise<{ markdown: string; fileName: string } | null>;
  setLastDesignPick: (pick: DesignPickResult | null) => void;
  setBeforeSnapshot: (img: string | null) => void;
  setAfterSnapshot: (img: string | null) => void;
  // First-Class Bots & Rover Chief-of-Staff Unified Context Hub
  refreshBots: () => Promise<void>;
  upsertBot: (params: Partial<BotConfig> & { name: string }) => Promise<BotConfig | null>;
  deleteBot: (bot: BotConfig) => Promise<boolean>;
  runBot: (bot: BotConfig, prompt: string, newSession?: boolean) => Promise<Thread | null>;
  refreshRoverOverview: () => Promise<void>;
  refreshContextHub: () => Promise<void>;
  upsertGlobalMemory: (
    params: GlobalMemoryWrite,
  ) => Promise<GlobalMemoryEntry | null>;
  deleteGlobalMemory: (entry: GlobalMemoryEntry) => Promise<void>;
  ensureRoverThread: (initial: {
    provider: AgentProvider;
    model?: string;
    profileId?: string;
    instanceId?: string;
    reasoningEffort?: string;
  }) => Promise<Thread | null>;
}

const wb = () => useWorkbenchStore.getState();

let memorySeq = 0;
let rateSeq=0, usageSeq=0, policySeq=0;
let needsSeq=0;
let taskSeq=0;
let racingSeq=0, dagSeq=0, judgeSeq=0, compactSeq=0;
let automationSeq=0, botSeq=0, hubSeq=0, overviewSeq=0;
type HostConnection = ReturnType<typeof wb>["transport"];
const currentHost = (host: HostConnection) => wb().transport === host;
function memoryFailure(host: HostConnection, error: unknown) {
  if(!currentHost(host))return;
  if (/memory_changed/.test(String(error))) {
    wb().showToast(wb().locale==="zh" ? "记忆已在别处更改，请核对最新内容。" : "This memory changed elsewhere. Check the latest version.", "info");
  } else reportFailure(host,error);
  void useV2Store.getState().refreshContextHub();
}
function reportFailure(host: HostConnection, error: unknown) {
  if(currentHost(host)) wb().showToast(error instanceof Error ? error.message : String(error), "error");
}

async function changeTrigger(method:"automation.pauseTrigger" | "automation.deleteTrigger",trigger: AutomationTrigger) {
  const host = wb().transport;
  if (!trigger.revision || wb().access !== "control" ||
      (method === "automation.deleteTrigger" && !wb().canManageAgents)) return false;
  try {
    await host.call(method, {id:trigger.id, expectedRevision:trigger.revision});
    if(!currentHost(host)) return false;
    automationSeq++;
    // Never let a stale control apply to a new revision while reloading.
    useV2Store.setState(({automationTriggers})=>({
      automationTriggers: automationTriggers.flatMap(t=>t.id!==trigger.id || t.revision!==trigger.revision
        ? [t] : method==="automation.deleteTrigger" ? [] : [{...t,enabled:false,revision:undefined}])
    }));
    return true;
  } catch (err) {
    reportFailure(host,err);
    return false;
  } finally {
    if(currentHost(host)) void useV2Store.getState().refreshAutomationTriggers();
  }
}

let taskFilter="";

export const useV2Store = create<V2State>((set, get) => ({
  needsYou: [],
  needsYouStale:false,
  orchestratorTasks: [],
  usageSummary: null,
  usageHost:null,
  usageRevision: 0,
  lastUsageEntry: null,
  rateLimitStatus: null,
  rateLimitHost: null,
  quotaHistory: new Map(),
  policyRules: null,
  verificationReports: {},
  racingSessions: [],
  activeRacingId: null,
  dagTree: null,
  dagScope: "",
  dagFailed: false,
  repoMemories: [],
  automationTriggers: [],
  bots: [],
  roverOverview: null,
  contextHub: null,
  contextHubFailed: false,
  discoveredPorts: [],
  lastDesignPick: null,
  beforeSnapshotBase64: null,
  afterSnapshotBase64: null,
  ...mobileQueue(set,get),
  loading: {},

  applyNeedsYou: (items,stale=false) => {
    needsSeq++;
    if(stale||!Array.isArray(items))set({needsYouStale:true});
    else set({needsYou:items,needsYouStale:false});
  },
  applyVerificationReport: (report) =>
    set((s) => ({
      verificationReports: {
        ...s.verificationReports,
        [report.threadId || report.worktreeId]: report,
      },
    })),
  applyRacingSession: (session) => {
    racingSeq++;
    set((s) => ({
      racingSessions: [
        session,
        ...s.racingSessions.filter((r) => r.id !== session.id),
      ],
    }));
  },
  applyDiscoveredPorts: (ports) => set({ discoveredPorts: ports }),
  applyUsageUpdated: (entry) => {
    set((s) => ({
      usageRevision: s.usageRevision + 1,
      lastUsageEntry: entry,
    }));
    // Analytics has its own subscription. Only the policy page consumes this summary.
    if (wb().settingsOpen && settingsPage(wb().settingsTab) === "policy") {
      if (usageRefreshTimer !== null) clearTimeout(usageRefreshTimer);
      usageRefreshTimer = setTimeout(() => {
        usageRefreshTimer = null;
        if (wb().settingsOpen && settingsPage(wb().settingsTab) === "policy") void get().refreshUsageSummary();
      }, 400);
    }
  },
  applyRateLimitStatus: (status) => {
    ++rateSeq;
    const host=connectedHost(wb()), key=selectedQuotaScope(wb());
    if(!host || !key)return;
    set(s=>({rateLimitStatus:status,rateLimitHost:host,
      quotaHistory:rememberQuota(s.quotaHistory,key,status,new Date().toISOString())}));
  },

  refreshRateLimitStatus: async () => {
    const {transport,activeNodeId}=wb();
    const seq=++rateSeq;
    if(!connectedHost(wb()))return;
    const current=()=>seq===rateSeq&&transport===wb().transport&&activeNodeId===connectedHost(wb());
    try {
      const status=await transport.call("rateLimit.status",undefined);
      if(current())get().applyRateLimitStatus(status);
    } catch {
      if(current())set({rateLimitStatus:null,rateLimitHost:activeNodeId});
    }
  },

  refreshNeedsYou: async () => {
    const {transport}=wb();
    const request=++needsSeq;
    try {
      const res=await transport.call("needsYou.list",undefined);
      if(request===needsSeq && wb().transport===transport)get().applyNeedsYou(res.items,res.stale);
    } catch {
      if(request===needsSeq && wb().transport===transport)set({needsYouStale:true});
    }
  },

  refreshOrchestratorTasks: async (roleId,repoId) => {
    const {transport}=wb();
    const request=++taskSeq;
    const key=JSON.stringify([wb().activeNodeId,roleId,repoId]);
    if(taskFilter!==key){
      taskFilter=key;
      set({orchestratorTasks:[]});
    }
    try {
      const res=await transport.call("orchestrator.listTasks",{roleId,repoId});
      if(transport===wb().transport&&request===taskSeq)set({orchestratorTasks:res.tasks??[]});
    } catch {
      // Retain the last known list only for the same project.
    }
  },

  upsertOrchestratorTask: async (task) => {
    const {transport}=wb();
    const key=taskFilter;
    if(wb().access!=="control")return false;
    try {
      const res=await transport.call("orchestrator.upsertTask",{task});
      if(wb().transport!==transport||taskFilter!==key)return false;
      taskSeq++;
      set((s) => ({
        orchestratorTasks:[res.task,...s.orchestratorTasks.filter((t)=>t.id!==res.task.id)],
      }));
      return true;
    }catch(err){
      if(wb().transport===transport)wb().showToast(err instanceof Error?err.message:String(err),"error");
      return false;
    }
  },

  compactThread: async (threadId, reason = "manual") => {
    const revision=++compactSeq;
    set((s) => ({ loading: { ...s.loading, compact: true } }));
    const host = wb().transport;
    try {
      const { record } = await host.call("context.compact", {
        threadId,
        reason,
      });
      if(!currentHost(host) || revision!==compactSeq) return null;
      await wb().loadThread(threadId);
      if(!currentHost(host) || revision!==compactSeq) return null;
      const zh = wb().locale === "zh";
      wb().showToast(
        zh
          ? `上下文已压缩 (${record.beforeTokens} → ${record.afterTokens} tokens)`
          : `Context compacted (${record.beforeTokens} → ${record.afterTokens} tokens)`,
        "success",
      );
      return record;
    } catch (err) {
      reportFailure(host,err);
      return null;
    } finally {
      if(currentHost(host) && revision===compactSeq) set((s) => ({ loading: { ...s.loading, compact: false } }));
    }
  },

  refreshUsageSummary: async (repoId) => {
    const {transport,activeNodeId}=wb();
    const seq=++usageSeq;
    const current=()=>seq===usageSeq&&transport===wb().transport&&activeNodeId===wb().activeNodeId;
    try {
      const summary=await transport.call("usage.summary",repoId?{repoId}:undefined);
      if(current())set({usageSummary:summary,usageHost:activeNodeId});
    } catch {
      if(current())set({usageSummary:null,usageHost:activeNodeId});
    }
  },

  refreshPolicyRules: async () => {
    const {transport, activeNodeId}=wb();
    const seq=++policySeq;
    const current=()=>seq===policySeq && transport===wb().transport && activeNodeId===wb().activeNodeId;
    try {
      const { rules } = await transport.call("policy.getRules", undefined);
      if(current()) set({ policyRules: rules });
    } catch {
      if(current()) set({ policyRules: null });
    }
  },

  savePolicyRules: async (rules) => {
    const {transport, activeNodeId} = wb();
    const current = () => transport === wb().transport && activeNodeId === connectedHost(wb()) &&
      wb().access === "control" && wb().canManageAgents;
    if (!activeNodeId || !current() || !rules.revision || get().policyRules?.revision !== rules.revision) return false;
    try {
      const res = await transport.call("policy.setRules", { rules });
      if (!current()) return false;
      ++policySeq;
      set({ policyRules: res.rules });
      void get().refreshUsageSummary();
      wb().showToast(wb().locale === "zh" ? "已保存权限与预算" : "Permissions and budget saved", "success");
      return true;
    } catch {
      if (current()) await get().refreshPolicyRules();
      return false;
    }
  },

  runVerification: async (worktreeId, threadId, ticket) => {
    if(get().loading.verification || wb().access!=="control") return null;
    const {transport,activeNodeId}=wb();
    const current=()=>transport===wb().transport && activeNodeId===wb().activeNodeId;
    set((s) => ({ loading: { ...s.loading, verification: true } }));
    try {
      const { report } = await transport.call("verification.run", {
        worktreeId,
        threadId,
        ticket,
      }, { timeoutMs: 615000 });
      if(!current()) return null;
      get().applyVerificationReport(report);
      const zh = wb().locale === "zh";
      wb().showToast(
        report.passed
          ? zh
            ? `验证门禁全部通过 (${report.checks.length} 项)`
            : `All ${report.checks.length} verification gates passed`
          : zh
            ? "部分验证门禁未通过"
            : "Verification gates reported failures",
        report.passed ? "success" : "error",
      );
      return report;
    } catch (err) {
      if(current()) wb().showToast(err instanceof Error ? err.message : String(err), "error");
      return null;
    } finally {
      if(current()) set((s) => ({ loading: { ...s.loading, verification: false } }));
    }
  },

  refreshRacingSessions: async () => {
    const host = wb().transport;
    const seq=++racingSeq;
    try {
      const res = await host.call("racing.get", undefined);
      if(currentHost(host) && seq===racingSeq) set({ racingSessions: res.sessions ?? [] });
    } catch {
      // ignore
    }
  },

  startRacing: async (opts) => {
    const {transport}=wb();
    set((s) => ({ loading: { ...s.loading, racing: true } }));
    try {
      const { session } = await transport.call("racing.start", opts,{timeoutMs:180000});
      if(transport!==wb().transport)return null;
      get().applyRacingSession(session);
      set({ activeRacingId: session.id });
      await wb().refreshAll().catch(()=>{});
      if(transport!==wb().transport)return session;
      if(session.status==="partial")wb().showToast(wb().locale==="zh"?"有方案启动失败，草稿和副本已保留。请先检查已启动的方案。":"Some launches failed. Draft and copies kept. Check existing runs before retrying.","error");
      else wb().showToast(
        wb().locale === "zh"
          ? `已启动 ${session.candidates.length} 路并行竞速`
          : `Started ${session.candidates.length}-way parallel race`,
        "success",
      );
      return session;
    } catch (err) {
      if(transport===wb().transport) wb().showToast(err instanceof Error ? err.message : String(err), "error");
      return null;
    } finally {
      if(transport===wb().transport) set((s) => ({ loading: { ...s.loading, racing: false } }));
    }
  },

  judgeRacing: async (sessionId) => {
    const seq=++judgeSeq;
    set((s) => ({ loading: { ...s.loading, judge: true } }));
    const host = wb().transport;
    try {
      const { session } = await host.call("racing.judge", { sessionId });
      if(!currentHost(host) || seq!==judgeSeq)return null;
      get().applyRacingSession(session);
      return session;
    } catch (err) {
      reportFailure(host,err);
      return null;
    } finally {
      if(currentHost(host) && seq===judgeSeq) set((s) => ({ loading: { ...s.loading, judge: false } }));
    }
  },

  adoptRacing: async (sessionId, winnerThreadId, cleanupLosers = false) => {
    const host = wb().transport;
    const {activeWorktreeId,activeThreadId}=wb();
    try {
      const rawRes = (await host.call("racing.adopt", {
        sessionId,
        winnerThreadId,
        cleanupLosers,
      })) as {
        session: RacingSession;
        cleanupRequested?: boolean;
        cleanupResults?: Array<{
          threadId: string;
          worktreeId: string;
          branch: string;
          status: string;
          reason: string;
        }>;
      };
      if(!currentHost(host))return;
      const { session } = rawRes;
      get().applyRacingSession(session);
      await wb().refreshAll();
      if(!currentHost(host) || activeWorktreeId!==wb().activeWorktreeId || activeThreadId!==wb().activeThreadId)return;
      await wb().selectThread(winnerThreadId);
      if(!currentHost(host))return;
      const zh = wb().locale === "zh";
      const cleanupRequested = rawRes.cleanupRequested ?? cleanupLosers;
      const results = rawRes.cleanupResults ?? [];
      if (!cleanupRequested) {
        wb().showToast(
          zh
            ? "已选定胜出方案（未合入原分支，未清理其余候选）"
            : "Selected winning candidate (no branch merge or cleanup performed)",
          "success",
        );
      } else {
        const cleaned = results.filter((r) => r.status === "cleaned").length;
        const skipped = results.filter((r) => r.status.startsWith("skipped")).length;
        const failed = results.filter((r) => r.status === "failed").length;
        if (failed > 0 || skipped > 0) {
          wb().showToast(
            zh
              ? `已选定胜出方案：已清理 ${cleaned} 个，跳过 ${skipped} 个，失败 ${failed} 个`
              : `Selected winner: ${cleaned} cleaned, ${skipped} skipped, ${failed} failed`,
            failed > 0 ? "error" : "info",
          );
        } else if (cleaned > 0) {
          wb().showToast(
            zh
              ? `已选定胜出方案，并清理 ${cleaned} 个空闲干净工作树（分支已保留）`
              : `Selected winner and removed ${cleaned} clean idle worktree(s) (branches kept)`,
            "success",
          );
        } else {
          wb().showToast(
            zh
              ? "已选定胜出方案（无需要清理的工作树）"
              : "Selected winner (no worktrees needed cleanup)",
            "success",
          );
        }
      }
    } catch (err) {
      reportFailure(host,err);
    }
  },

  setActiveRacingId: (id) => set({ activeRacingId: id }),

  refreshDagTree: async (repoId) => {
    const host = wb().transport;
    const seq=++dagSeq;
    if(get().dagScope!==(repoId??""))set({dagScope:repoId??"",dagTree:null,dagFailed:false});
    try {
      const dagTree = await host.call(
        "dag.tree",
        repoId ? { repoId } : undefined,
      );
      if(currentHost(host) && seq===dagSeq)set({ dagTree, dagFailed:false });
    } catch {
      if(currentHost(host) && seq===dagSeq)set({dagFailed:true});
    }
  },

  refreshRepoMemories: async (repoId) => {
    if (!repoId) return;
    const transport = wb().transport;
    const seq = ++memorySeq;
    try {
      const { memories } = await transport.call("memory.list", { repoId });
      if (seq !== memorySeq || transport !== wb().transport) return;
      set({ repoMemories: (memories ?? []).filter(m => m.repoId === repoId) });
    } catch (error) {
      if (seq === memorySeq && transport === wb().transport)
        wb().showToast(error instanceof Error ? error.message : String(error), "error");
    }
  },

  upsertRepoMemory: async (memory) => {
    const transport = wb().transport;
    try {
      const res = await transport.call("memory.upsert", { memory });
      if (transport !== wb().transport) return false;
      if (wb().worktrees.find(w => w.id === wb().activeWorktreeId)?.repoId === memory.repoId) {
        ++memorySeq;
        set((s) => ({
          repoMemories: [
            res.memory,
            ...s.repoMemories.filter((m) => m.repoId === memory.repoId && m.id !== res.memory.id),
          ],
        }));
      }
      wb().showToast(
        wb().locale === "zh" ? "仓库记忆已保存" : "Saved project memory", "success",
      );
      return true;
    } catch (err) {
      wb().showToast(err instanceof Error ? err.message : String(err), "error");
      return false;
    }
  },

  deleteRepoMemory: async ({repoId, id, revision}) => {
    const transport = wb().transport;
    try {
      await transport.call("memory.delete", { repoId, id, expectedRevision: revision });
      if (transport !== wb().transport) return false;
      if (wb().worktrees.find(w => w.id === wb().activeWorktreeId)?.repoId === repoId) {
        ++memorySeq;
        set((s) => ({ repoMemories: s.repoMemories.filter((m) => m.repoId !== repoId || m.id !== id) }));
      }
      return true;
    } catch (err) {
      wb().showToast(err instanceof Error ? err.message : String(err), "error");
      return false;
    }
  },

  refreshAutomationTriggers: async () => {
    // The sidebar needs all repositories. Each panel filters the shared list locally.
    const host=wb().transport, request=++automationSeq;
    try {
      const { triggers } = await host.call("automation.listTriggers", undefined);
      if(currentHost(host) && request===automationSeq) set({ automationTriggers: triggers ?? [] });
    } catch {
      // Keep the last known revisions during a brief disconnect.
    }
  },

  upsertAutomationTrigger: async (trigger, onError, confirmTarget = false, confirmBudgetRemoval = false) => {
    const host = wb().transport;
    if(!wb().canManageAgents || wb().access!=="control")return false;
    try {
      const res = await host.call("automation.upsertTrigger", { trigger, confirmTarget, confirmBudgetRemoval });
      if(!currentHost(host))return false;
      automationSeq++;
      set((s) => ({
        automationTriggers: [
          res.trigger,
          ...s.automationTriggers.filter((t) => t.id !== res.trigger.id),
        ],
      }));
      return true;
    } catch (err) {
      if(currentHost(host)) {
        if(onError) onError(err instanceof Error ? err.message : String(err));
        else reportFailure(host,err);
        void get().refreshAutomationTriggers();
      }
      return false;
    }
  },

  pauseAutomationTrigger: (trigger) => changeTrigger("automation.pauseTrigger",trigger),
  deleteAutomationTrigger: (trigger) => changeTrigger("automation.deleteTrigger",trigger),

  wakeHost: async (mac, broadcastAddr, hostToProbe, port) => {
    const host = wb().transport;
    try {
      const res = await host.call("wol.wake", {
        mac,
        broadcastAddr,
        hostToProbe,
        port,
      });
      if(!currentHost(host))return false;
      wb().showToast(
        res.reachable
          ? wb().locale === "zh"
            ? "唤醒包已发送，宿主机已上线"
            : "Magic packet sent — host is reachable"
          : wb().locale === "zh"
            ? "WOL 唤醒魔术包已广播"
            : "Wake-on-LAN magic packet broadcast",
        "success",
      );
      return res.sent;
    } catch (err) {
      reportFailure(host,err);
      return false;
    }
  },

  exportAuditBundle: async (threadId, worktreeId) => {
    const host = wb().transport;
    try {
      const res = await host.call("review.exportAuditBundle", {
        threadId,
        worktreeId,
      });
      return currentHost(host) && wb().activeThreadId===threadId ? res : null;
    } catch (err) {
      reportFailure(host,err);
      return null;
    }
  },

  setLastDesignPick: (pick) => set({ lastDesignPick: pick }),
  setBeforeSnapshot: (img) => set({ beforeSnapshotBase64: img }),
  setAfterSnapshot: (img) => set({ afterSnapshotBase64: img }),

  refreshBots: async () => {
    const host=wb().transport; const request=++botSeq;
    try {
      const res = await host.call("bot.list", undefined);
      if(!currentHost(host) || request!==botSeq)return;
      set({ bots: res.bots ?? [] });
    } catch {
      // daemon offline or older build
    }
  },

  upsertBot: async (params) => {
    const host=wb().transport;
    if(!wb().canManageAgents || wb().access!=="control" || get().loading.bot)return null;
    set((s) => ({ loading: { ...s.loading, bot: true } }));
    try {
      const res = await host.call("bot.upsert", params);
      if(!currentHost(host))return null;
      botSeq++;
      set((s) => ({
        bots: [res.bot, ...s.bots.filter((b) => b.id !== res.bot.id)],
      }));
      wb().showToast(
        wb().locale === "zh" ? `角色「${res.bot.name}」已保存` : `Role "${res.bot.name}" saved`,
        "success",
      );
      return res.bot;
    } catch (err) {
      reportFailure(host,err);
      return null;
    } finally {
      if(currentHost(host))set((s) => ({ loading: { ...s.loading, bot: false } }));
    }
  },

  deleteBot: async (bot) => {
    const host=wb().transport;
    if(!wb().canManageAgents || wb().access!=="control")return false;
    try {
      await host.call("bot.delete", { id:bot.id, expectedUpdatedAt:bot.updatedAt });
      if(!currentHost(host))return false;
      botSeq++;
      set((s) => ({ bots: s.bots.filter((b) => b.id !== bot.id || b.updatedAt!==bot.updatedAt) }));
      wb().showToast(wb().locale === "zh" ? "Bot 已删除" : "Bot deleted", "info");
      return true;
    } catch (err) {
      reportFailure(host,err);
      return false;
    } finally {
      if(currentHost(host))void get().refreshBots();
    }
  },

  runBot: async (bot, prompt, newSession = false) => {
    const host=wb().transport;
    if(get().loading.botRun || wb().access!=="control" || !bot.enabled ||
       (!newSession && !prompt.trim()))return null;
    set((s) => ({ loading: { ...s.loading, botRun: true } }));
    try {
      const res = await host.call("bot.run", {
        id:bot.id, expectedUpdatedAt:bot.updatedAt, prompt, newSession, requestId:crypto.randomUUID(),
      });
      if(!currentHost(host))return null;
      botSeq++;
      set((s) => ({
        bots: [res.bot, ...s.bots.filter((b) => b.id !== res.bot.id)],
      }));
      // Only the still-mounted bot view decides whether to select the thread.
      // A late reply must never navigate away from a new conversation.
      useWorkbenchStore.setState((s) => ({
        threads:s.threads.some(t=>t.id===res.thread.id)?s.threads:[res.thread,...s.threads],
      }));
      return res.thread;
    } catch (err) {
      reportFailure(host,err);
      if(currentHost(host)) {
        void get().refreshBots();
      }
      return null;
    } finally {
      if(currentHost(host))set((s) => ({ loading: { ...s.loading, botRun: false } }));
    }
  },

  refreshRoverOverview: async () => {
    const host=wb().transport; const request=++overviewSeq;
    try {
      const overview = await host.call("rover.overview", undefined);
      if(!currentHost(host) || request!==overviewSeq)return;
      set({ roverOverview: overview });
    } catch {
      // ignore if disconnected
    }
  },

  refreshContextHub: async () => {
    const host=wb().transport; const request=++hubSeq;
    set((s) => ({ contextHubFailed:false, loading: { ...s.loading, contextHub: true } }));
    try {
      const hub = await host.call("rover.contextHub", undefined);
      if(!currentHost(host) || request!==hubSeq)return;
      set({ contextHub: hub, contextHubFailed:false });
    } catch {
      if(currentHost(host) && request===hubSeq)set({contextHubFailed:true});
    } finally {
      if(currentHost(host) && request===hubSeq)set((s) => ({ loading: { ...s.loading, contextHub: false } }));
    }
  },

  upsertGlobalMemory: async (params) => {
    const host=wb().transport;
    if(wb().access!=="control")return null;
    try {
      const res = await host.call("rover.memory.upsert", params);
      if(!currentHost(host))return null;
      void get().refreshContextHub();
      void get().refreshRoverOverview();
      const zh=wb().locale==="zh";
      wb().showToast(res.mirrored
        ? (zh?"已保存全局记忆":"Global memory saved")
        : (zh?"已保存，但无法更新本地 Markdown 副本。":"Saved, but could not update the local Markdown copy."),
        res.mirrored?"success":"info",
      );
      return res.memory;
    } catch (err) {
      memoryFailure(host,err);
      return null;
    }
  },

  deleteGlobalMemory: async (entry) => {
    const host=wb().transport;
    if(wb().access!=="control")return;
    try {
      const res=await host.call("rover.memory.delete", {id:entry.id,expectedUpdatedAt:entry.updatedAt});
      if(!currentHost(host))return;
      if(!res.mirrored)wb().showToast(wb().locale==="zh" ? "已删除记忆，但无法移除本地 Markdown 副本。" : "Deleted memory. The local Markdown copy could not be removed.", "info");
      void get().refreshContextHub();
      void get().refreshRoverOverview();
    } catch (err) {
      memoryFailure(host,err);
    }
  },

  ensureRoverThread: async (initial) => {
    const host=wb().transport;
    try {
      const {thread}=await host.call("rover.thread",{initial});
      if (!currentHost(host) || thread.id!=="rover_main" || thread.worktreeId!=="wt_rover_main" || thread.roleId!=="rover")return null;
      // A late response may populate the catalog. Only the initiating,
      // still-visible composer can select it or submit the first prompt.
      useWorkbenchStore.setState(s=>s.threads.some(t=>t.id===thread.id)
        ? s : {threads:[...s.threads,thread]});
      return thread;
    } catch (err) {
      reportFailure(host,err);
      return null;
    }
  },
}));

// A host facade changes even when a previously connected node is selected
// again. Only device preferences and explicitly routed drafts outlive it.
useWorkbenchStore.subscribe?.((next,prev)=>{
  if(next.transport===prev.transport && next.nodes===prev.nodes && next.connectionState===prev.connectionState && next.activeNodeId===prev.activeNodeId)return;
  const state=useV2Store.getState();
  const quotaHistory=next.nodes===prev.nodes && next.connectionState===prev.connectionState
    ? state.quotaHistory : pruneQuotas(state.quotaHistory,next);
  if(next.transport===prev.transport){
    if(connectedHost(prev)!==connectedHost(next) || selectedQuotaScope(next)!==selectedQuotaScope(prev)) {
      ++rateSeq;
      useV2Store.setState({rateLimitStatus:null,rateLimitHost:null,quotaHistory});
    } else if (state.quotaHistory!==quotaHistory)useV2Store.setState({quotaHistory});
    return;
  }
  ++rateSeq;
  needsSeq++;
  taskSeq++;
  memorySeq++;
  taskFilter="";
  if(usageRefreshTimer!==null){clearTimeout(usageRefreshTimer);usageRefreshTimer=null;}
  useV2Store.setState({...useV2Store.getInitialState(),offlineQueue:state.offlineQueue,quotaHistory});
});
